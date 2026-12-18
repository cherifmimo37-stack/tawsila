
const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const crypto = require("crypto");
const admin = require("firebase-admin");

// Firebase Admin خاص بمشروع AUTO OUARGLA فقط.
// إذا لم تُضبط مفاتيح Firebase في Render يبقى الخادم يعمل دون إرسال إشعارات.
let firebaseMessaging = null;
try {
    const firebaseProjectId = process.env.FIREBASE_PROJECT_ID;
    const firebaseClientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const firebasePrivateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
    if (firebaseProjectId && firebaseClientEmail && firebasePrivateKey) {
        admin.initializeApp({
            credential: admin.credential.cert({
                projectId: firebaseProjectId,
                clientEmail: firebaseClientEmail,
                privateKey: firebasePrivateKey
            })
        });
        firebaseMessaging = admin.messaging();
        console.log("Firebase Cloud Messaging is ready.");
    } else {
        console.log("Firebase push is waiting for Render environment variables.");
    }
} catch (firebaseError) {
    console.error("Firebase initialization failed:", firebaseError.message);
}

async function sendPushToTokens(tokens, title, body, data = {}) {
    if (!firebaseMessaging || !Array.isArray(tokens) || tokens.length === 0) return 0;
    const uniqueTokens = [...new Set(tokens.filter(token => typeof token === "string" && token.length >= 80))].slice(0, 500);
    if (!uniqueTokens.length) return 0;
    try {
        // Data-only, high-priority messages are rendered by our Android service.
        // This guarantees the branded small icon, large logo and sound in foreground/background.
        const messageData = Object.fromEntries(
            Object.entries({ title, body, ...data }).map(([key, value]) => [key, String(value)])
        );
        const result = await firebaseMessaging.sendEachForMulticast({
            tokens: uniqueTokens,
            data: messageData,
            android: {
                priority: "high",
                ttl: 15 * 60 * 1000
            }
        });
        const invalidTokens = [];
        result.responses.forEach((response, index) => {
            const errorCode = response.error && response.error.code;
            if (errorCode === "messaging/registration-token-not-registered" ||
                errorCode === "messaging/invalid-registration-token") {
                invalidTokens.push(uniqueTokens[index]);
            }
        });
        if (invalidTokens.length) {
            await Promise.all([
                pool.query("DELETE FROM driver_push_tokens WHERE token = ANY($1::text[])", [invalidTokens]),
                pool.query("DELETE FROM customer_push_tokens WHERE token = ANY($1::text[])", [invalidTokens]),
                pool.query("DELETE FROM admin_push_tokens WHERE token = ANY($1::text[])", [invalidTokens])
            ]);
        }
        return Number(result.successCount) || 0;
    } catch (pushError) {
        console.error("Push delivery failed:", pushError.message);
        return 0;
    }
}

async function sendDriverPush(driverId, title, body, data = {}) {
    if (driverId == null) return 0;
    try {
        const result = await pool.query(
            "SELECT token FROM driver_push_tokens WHERE driver_id = $1",
            [String(driverId)]
        );
        return await sendPushToTokens(result.rows.map(row => row.token), title, body, data);
    } catch (pushError) {
        console.error("Driver push lookup failed:", pushError.message);
        return 0;
    }
}

async function sendAdminPush(title, body, data = {}) {
    try {
        const result = await pool.query("SELECT token FROM admin_push_tokens");
        return await sendPushToTokens(result.rows.map(row => row.token), title, body, data);
    } catch (pushError) {
        console.error("Admin push lookup failed:", pushError.message);
        return 0;
    }
}

async function sendCustomerPush(rideId, title, body, data = {}) {
    try {
        const result = await pool.query(
            "SELECT token FROM customer_push_tokens WHERE ride_id = $1",
            [String(rideId)]
        );
        await sendPushToTokens(result.rows.map(row => row.token), title, body, data);
    } catch (pushError) {
        console.error("Customer push lookup failed:", pushError.message);
    }
}

// عند إلغاء طلب عام لم يُسند بعد إلى سائق، نُبلغ السائقين القريبين
// حتى لا تبقى لديهم تنبيهات بطلب لم يعد موجوداً.
async function sendNearbyDriversPushForRide(ride, title, body, data = {}) {
    try {
        const pickup = ride && ride.pickup_location;
        if (!validCoordinatePair(pickup)) return;
        const result = await pool.query(
            `SELECT p.token
             FROM driver_push_tokens p
             INNER JOIN drivers d ON d.id = p.driver_id
             WHERE d.online = TRUE
               AND d.subscription_status = 'active'
               AND (d.subscription_expires_at IS NULL OR d.subscription_expires_at > NOW())
               /* Use the last saved location for push delivery while the app is closed. */
               AND d.latitude IS NOT NULL AND d.longitude IS NOT NULL
               AND (
                   6371 * ACOS(LEAST(1, GREATEST(-1,
                       COS(RADIANS($1)) * COS(RADIANS(d.latitude))
                       * COS(RADIANS(d.longitude) - RADIANS($2))
                       + SIN(RADIANS($1)) * SIN(RADIANS(d.latitude))
                   )))
               ) <= 15`,
            [Number(pickup.lat), Number(pickup.lng)]
        );
        await sendPushToTokens(result.rows.map(row => row.token), title, body, data);
    } catch (pushError) {
        console.error("Nearby driver push lookup failed:", pushError.message);
    }
}

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is missing!");
    process.exit(1);
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});

pool.on("error", (error) => {
    console.error("PostgreSQL pool error:", error.message);
});

// حماية أساسية لواجهات الإنتاج دون تعطيل الخرائط أو تحديد الموقع.
app.disable("x-powered-by");
// Render يعمل خلف reverse proxy واحد؛ نعتمد عنوان العميل الذي يحدده Express.
app.set("trust proxy", 1);
app.use((req, res, next) => {
    res.set({
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "SAMEORIGIN",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Permissions-Policy": "geolocation=(self), camera=(), microphone=()"
    });
    next();
});

// محدد محاولات بسيط داخل نسخة الخادم الحالية.
const requestLimits = new Map();
function createRateLimiter({ windowMs, max, message }) {
    return (req, res, next) => {
        // لا نقرأ X-Forwarded-For يدوياً حتى لا يستطيع العميل تزويره لتجاوز الحد.
        const ip = req.ip || req.socket.remoteAddress || "unknown";
        const key = ip + ":" + req.path;
        const now = Date.now();
        let entry = requestLimits.get(key);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            requestLimits.set(key, entry);
        }
        entry.count += 1;
        if (entry.count > max) {
            res.set("Retry-After", String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
            return res.status(429).json({ success: false, message });
        }
        if (requestLimits.size > 5000) {
            for (const [savedKey, savedEntry] of requestLimits) {
                if (savedEntry.resetAt <= now) requestLimits.delete(savedKey);
            }
        }
        next();
    };
}

function safeStringEqual(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const adminLoginLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: "محاولات دخول كثيرة. انتظر 15 دقيقة ثم حاول مجدداً."
});
const driverLoginLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 12,
    message: "محاولات دخول كثيرة. انتظر قليلاً ثم حاول مجدداً."
});
const driverRegistrationLimiter = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: 8,
    message: "تم تجاوز عدد محاولات التسجيل. حاول لاحقاً."
});
const rideCreationLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 8,
    message: "أرسلت طلبات كثيرة خلال وقت قصير. انتظر قليلاً قبل المحاولة."
});
const customerRegistrationLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 12,
    message: "محاولات تسجيل كثيرة. حاول مرة أخرى بعد قليل."
});

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

function sendError(res, error) {
    console.error(error);
    return res.status(500).json({
        success: false,
        message: "حدث خطأ في الخادم، حاول مرة أخرى"
    });
}

function validText(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function validId(value) {
    return /^\d{1,16}$/.test(String(value || ""));
}

// معرفات فريدة عملياً حتى عند استقبال طلبات متزامنة في نفس اللحظة.
function generateRecordId() {
    return Date.now() * 1000 + crypto.randomInt(0, 1000000);
}

function validCoordinatePair(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        value.lat === null || value.lat === "" || value.lng === null || value.lng === "") return false;
    const lat = Number(value.lat);
    const lng = Number(value.lng);
    return Number.isFinite(lat) && Number.isFinite(lng) &&
        lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}


// ================= NEARBY DESTINATION PLACES =================
app.get("/api/places/nearby", async (req, res) => {
    try {
        const lat=Number(req.query.lat), lng=Number(req.query.lng);
        if(!Number.isFinite(lat)||!Number.isFinite(lng)||lat < -90||lat > 90||lng < -180||lng > 180)
            return res.status(400).json({success:false,places:[]});
        const query='[out:json][timeout:12];(node(around:5000,'+lat+','+lng+')["amenity"~"place_of_worship|hospital|clinic|school|pharmacy|restaurant|fuel|bank"];way(around:5000,'+lat+','+lng+')["amenity"~"place_of_worship|hospital|clinic|school|pharmacy|restaurant|fuel|bank"];node(around:5000,'+lat+','+lng+')["shop"];way(around:5000,'+lat+','+lng+')["shop"];);out center tags 35;';
        const response=await fetch("https://overpass-api.de/api/interpreter?data="+encodeURIComponent(query),{signal:AbortSignal.timeout(16000),headers:{"Accept":"application/json"}});
        if(!response.ok) throw new Error("Nearby places service unavailable");
        const data=await response.json();
        const labels={hospital:"مستشفى",clinic:"عيادة",pharmacy:"صيدلية",school:"مدرسة",place_of_worship:"مسجد أو مكان عبادة",restaurant:"مطعم",fuel:"محطة وقود",bank:"بنك"};
        const places=(data.elements||[]).map(el=>{
            const t=el.tags||{}, point=el.center||el;
            const kind=t.amenity||"shop";
            const name=t["name:ar"]||t.name||labels[kind]||"محل";
            return {name,address:name+(labels[kind]?" — "+labels[kind]:" — "+(t.shop||"محل")),lat:point.lat,lng:point.lon,type:labels[kind]||"محل"};
        }).filter(p=>Number.isFinite(p.lat)&&Number.isFinite(p.lng)).slice(0,35);
        res.json({success:true,places});
    } catch(error) {
        console.error("Nearby places error:",error);
        res.status(502).json({success:false,places:[]});
    }
});

// ================= TAWSILA PLACE SEARCH =================

// تخزين مؤقت لنتائج البحث لمدة 5 دقائق
const placeSearchCache = new Map();

app.get("/api/places/search", async (req, res) => {
    try {
        const q = String(req.query.q || "").trim();

        if (q.length < 2 || q.length > 80) {
            return res.json({
                success: true,
                places: []
            });
        }

        const cacheKey = q.toLowerCase();
        const cached = placeSearchCache.get(cacheKey);

        if (cached && cached.expiresAt > Date.now()) {
            return res.json({
                success: true,
                places: cached.places
            });
        }

        const params = new URLSearchParams({
            q: q + ", Ouargla, Algeria",
            lat: "31.95",
            lon: "5.32",
            zoom: "10",
            limit: "8",
            lang: "ar"
        });

        const response = await fetch(
            "https://photon.komoot.io/api/?" + params,
            {
                signal: AbortSignal.timeout(8000),
                headers: {
                    "Accept": "application/json"
                }
            }
        );

        if (!response.ok) {
            throw new Error("Place search service unavailable");
        }

        const data = await response.json();

        const places = (data.features || [])
            .filter(feature => {
                const props = feature.properties || {};
                return props.countrycode === "DZ";
            })
            .map(feature => {
                const props = feature.properties || {};
                const coords = feature.geometry?.coordinates || [];

                return {
                    name: props.name || "",
                    city: props.city || props.county || "",
                    district: props.district || "",
                    street: props.street || "",
                    address: [
                        props.name,
                        props.street,
                        props.district,
                        props.city || props.county
                    ].filter(Boolean).join("، "),
                    lat: Number(coords[1]),
                    lng: Number(coords[0])
                };
            })
            .filter(place =>
                place.name &&
                Number.isFinite(place.lat) &&
                Number.isFinite(place.lng)
            );

        placeSearchCache.set(cacheKey, {
            places,
            expiresAt: Date.now() + 5 * 60 * 1000
        });

        // الحد من حجم التخزين المؤقت
        if (placeSearchCache.size > 200) {
            const firstKey = placeSearchCache.keys().next().value;
            placeSearchCache.delete(firstKey);
        }

        return res.json({
            success: true,
            places
        });

    } catch (error) {
        console.error("Place search error:", error.message);

        return res.status(503).json({
            success: false,
            message: "البحث عن الأماكن غير متاح حالياً",
            places: []
        });
    }
});

// ================= END TAWSILA PLACE SEARCH =================

// ================= PASSWORD SECURITY =================

const scryptAsync = require("util").promisify(crypto.scrypt);

async function hashPassword(password){

    const salt = crypto.randomBytes(16).toString("hex");

    const key = await scryptAsync(
        password,
        salt,
        64
    );

    return salt + ":" + key.toString("hex");
}


async function verifyPassword(password, storedHash){

    try{

        if(
            typeof password !== "string" ||
            typeof storedHash !== "string"
        ){
            return false;
        }

        const parts = storedHash.split(":");

        if(parts.length !== 2){
            return false;
        }

        const salt = parts[0];
        const storedKey = Buffer.from(parts[1], "hex");

        if(
            !/^[a-f0-9]{32}$/i.test(salt) ||
            storedKey.length !== 64
        ){
            return false;
        }

        const key = await scryptAsync(
            password,
            salt,
            64
        );

        return crypto.timingSafeEqual(
            key,
            storedKey
        );

    }catch(error){

        console.error("Password verification error:", error);

        return false;

    }

}

// ================= DRIVER SESSION SECURITY =================

function hashSessionToken(token){

    return crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

}


async function createDriverSession(driverId){

    // حذف الجلسات المنتهية
    await pool.query(
        "DELETE FROM driver_sessions WHERE expires_at <= NOW()"
    );

    // إنشاء رمز عشوائي قوي
    const token = crypto
        .randomBytes(32)
        .toString("hex");

    const tokenHash = hashSessionToken(token);

    // صلاحية الجلسة 30 يوماً
    const expiresAt = new Date(
        Date.now() + (30 * 24 * 60 * 60 * 1000)
    );

    await pool.query(
        `INSERT INTO driver_sessions
         (token_hash, driver_id, expires_at)
         VALUES ($1, $2, $3)`,
        [
            tokenHash,
            String(driverId),
            expiresAt
        ]
    );

    return {
        token,
        expiresAt
    };

}


 // ================= VERIFY DRIVER SESSION =================

async function getDriverFromSession(token){

    if(
        typeof token !== "string" ||
        !/^[a-f0-9]{64}$/i.test(token)
    ){
        return null;
    }

    const tokenHash = hashSessionToken(token);

    const result = await pool.query(
        `SELECT drivers.*
         FROM driver_sessions
         INNER JOIN drivers
         ON drivers.id = driver_sessions.driver_id
         WHERE driver_sessions.token_hash = $1
         AND driver_sessions.expires_at > NOW()`,
        [tokenHash]
    );

    if(!result.rowCount){
        return null;
    }

    return formatDriver(result.rows[0]);

}

// ================= END VERIFY DRIVER SESSION =================


// ================= END DRIVER SESSION SECURITY =================


// ================= END PASSWORD SECURITY =================


// ================= DATABASE SETUP =================

async function initializeDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS customers (
            id BIGINT PRIMARY KEY,
            name TEXT NOT NULL,
            phone TEXT NOT NULL UNIQUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS drivers (
            id BIGINT PRIMARY KEY,
            name TEXT NOT NULL,
            phone TEXT NOT NULL UNIQUE,
            car TEXT NOT NULL,
            plate TEXT NOT NULL,
            online BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    
    // بيانات الاشتراك الشهري للسائقين
    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'active'
    `);

    // الحسابات الجديدة تبدأ غير متصلة إلى أن يفعّلها المشرف ويختار السائق الاتصال.
    await pool.query("ALTER TABLE drivers ALTER COLUMN online SET DEFAULT FALSE");

    // بلدية نشاط السائق دون المساس بالحسابات المسجلة سابقاً
    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS municipality TEXT
    `);

    // لون المركبة المسجل من السائق.
    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT ''
    `);

    // جنس السائق لتمييز سائقات أوطو على خريطة الزبون
    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT 'male'
    `);

    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS subscription_started_at TIMESTAMPTZ
    `);

    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS subscription_expires_at TIMESTAMPTZ
    `);

    // Referral system: additive migration; preserve all existing driver/subscription records.
    await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS referral_code TEXT`);
    await pool.query(`UPDATE drivers SET referral_code = 'AUTO' || upper(substr(md5(id::text),1,8)) WHERE referral_code IS NULL OR referral_code = ''`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS drivers_referral_code_uidx ON drivers(referral_code)`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_referrals (
            id BIGSERIAL PRIMARY KEY,
            inviter_driver_id BIGINT REFERENCES drivers(id) ON DELETE SET NULL,
            referred_driver_id BIGINT NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
            referral_code TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','rewarded')),
            reward_days INTEGER NOT NULL DEFAULT 7 CHECK (reward_days = 7),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            rewarded_at TIMESTAMPTZ,
            CHECK (inviter_driver_id IS NULL OR inviter_driver_id <> referred_driver_id)
        )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS driver_referrals_inviter_idx ON driver_referrals(inviter_driver_id, created_at DESC)`);

    
    // تحويل حسابات السائقين القديمة إلى انتظار تفعيل الاشتراك
    await pool.query(`
        UPDATE drivers
        SET subscription_status = 'pending'
        WHERE subscription_status = 'active'
          AND subscription_expires_at IS NULL
    `);


    
    // سجل تاريخ اشتراكات السائقين
    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_subscription_history (
            id BIGSERIAL PRIMARY KEY,
            driver_id BIGINT NOT NULL,
            action TEXT NOT NULL
                CHECK (action IN ('activate', 'renew')),
            subscription_started_at TIMESTAMPTZ NOT NULL,
            subscription_expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS
        idx_driver_subscription_history_driver
        ON driver_subscription_history (driver_id, created_at DESC)
    `);


    await pool.query(`
        CREATE TABLE IF NOT EXISTS rides (
            id BIGINT PRIMARY KEY,
            customer_name TEXT NOT NULL,
            customer_phone TEXT NOT NULL,
            pickup TEXT NOT NULL,
            destination TEXT NOT NULL,
            price NUMERIC NOT NULL DEFAULT 0,
            distance NUMERIC NOT NULL DEFAULT 0,
            car_type TEXT,
            pickup_location JSONB,
            destination_coords JSONB,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'offered', 'accepted', 'started', 'completed', 'rejected', 'cancelled')),
            driver_id BIGINT REFERENCES drivers(id),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    // الطلبات التي يخفيها السائق من قائمته فقط، دون حذف طلب الزبون من النظام.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_hidden_rides (
            driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
            ride_id BIGINT NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (driver_id, ride_id)
        )
    `);
    await pool.query(`
        CREATE INDEX IF NOT EXISTS driver_hidden_rides_ride_id_idx
        ON driver_hidden_rides(ride_id)
    `);

    // تتبع آخر تحديث للطلب حتى تظهر حالات القبول والرفض والإلغاء مؤقتاً في لوحة السائق.
    await pool.query(`
        ALTER TABLE rides
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    `);
    await pool.query(`
        CREATE OR REPLACE FUNCTION tawsila_touch_ride_updated_at()
        RETURNS TRIGGER
        LANGUAGE plpgsql
        AS $tawsila$
        BEGIN
            NEW.updated_at = NOW();
            RETURN NEW;
        END;
        $tawsila$
    `);
    await pool.query(`
        DROP TRIGGER IF EXISTS tawsila_rides_updated_at_trigger ON rides
    `);
    await pool.query(`
        CREATE TRIGGER tawsila_rides_updated_at_trigger
        BEFORE UPDATE ON rides
        FOR EACH ROW
        EXECUTE FUNCTION tawsila_touch_ride_updated_at()
    `);

    // توسيع حالات الرحلة دون حذف أو تعديل السجلات القديمة.
    await pool.query(`
        ALTER TABLE rides DROP CONSTRAINT IF EXISTS rides_status_check
    `);
    await pool.query(`
        ALTER TABLE rides
        ADD CONSTRAINT rides_status_check
        CHECK (status IN ('pending', 'offered', 'accepted', 'started', 'completed', 'rejected', 'cancelled'))
    `);

        // إضافة كلمة المرور دون المساس بالحسابات القديمة
    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS password_hash TEXT
    `);

    
    // مواقع السائقين على الخريطة
    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION
    `);

    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION
    `);

    await pool.query(`
        ALTER TABLE drivers
        ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMPTZ
    `);


    await pool.query(`
        ALTER TABLE rides
        ADD COLUMN IF NOT EXISTS tracking_token_hash TEXT
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS rides_status_idx
        ON rides(status)
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS rides_driver_id_idx
        ON rides(driver_id)
    `);

    // Sequential customer radar dispatch tables.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS ride_dispatch (
            ride_id BIGINT PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            radius_km NUMERIC NOT NULL DEFAULT 2,
            max_radius_km NUMERIC NOT NULL DEFAULT 15,
            attempt_timeout_seconds INTEGER NOT NULL DEFAULT 20,
            current_driver_id BIGINT REFERENCES drivers(id) ON DELETE SET NULL,
            attempt_expires_at TIMESTAMPTZ,
            next_search_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            attempt_no INTEGER NOT NULL DEFAULT 0,
            finished BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS ride_dispatch_attempts (
            id BIGSERIAL PRIMARY KEY,
            ride_id BIGINT NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
            driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
            attempt_no INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','offered','expired','rejected','accepted','cancelled')),
            sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at TIMESTAMPTZ NOT NULL,
            responded_at TIMESTAMPTZ,
            UNIQUE (ride_id, driver_id),
            UNIQUE (ride_id, attempt_no)
        )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS ride_dispatch_attempts_ride_idx ON ride_dispatch_attempts(ride_id, attempt_no)`);

    
    // تقييمات الزبائن بعد اكتمال الرحلات.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_ratings (
            id BIGSERIAL PRIMARY KEY,
            ride_id BIGINT NOT NULL UNIQUE REFERENCES rides(id) ON DELETE CASCADE,
            driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
            rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
            comment TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS driver_ratings_driver_id_idx
        ON driver_ratings(driver_id, created_at DESC)
    `);

    // جلسات دخول السائقين
    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_sessions (
            token_hash TEXT PRIMARY KEY,
            driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS driver_sessions_driver_id_idx
        ON driver_sessions(driver_id)
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_push_tokens (
            token TEXT PRIMARY KEY,
            driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS driver_push_tokens_driver_id_idx
        ON driver_push_tokens(driver_id)
    `);

    // رمز إشعارات جهاز الإدارة بعد التحقق من مفتاح المشرف.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS admin_push_tokens (
            token TEXT PRIMARY KEY,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    // يمنع تكرار تنبيه قرب نهاية الاشتراك لنفس تاريخ الانتهاء.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS driver_subscription_notifications (
            driver_id BIGINT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
            subscription_expires_at TIMESTAMPTZ NOT NULL,
            notification_type TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (driver_id, subscription_expires_at, notification_type)
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS customer_push_tokens (
            token TEXT PRIMARY KEY,
            ride_id BIGINT NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS customer_push_tokens_ride_id_idx
        ON customer_push_tokens(ride_id)
    `);


    console.log("PostgreSQL tables are ready.");
}

// ================= DATA FORMAT =================

function formatDriver(row) {
    return {
        id: Number(row.id),
        name: row.name,
        phone: row.phone,
        car: row.car,
        plate: row.plate,
        color: row.color || "",
        municipality: row.municipality || "",
        gender: row.gender || "male",
        online: row.online,
        rating: row.rating == null ? null : Number(row.rating),
        ratingCount: Number(row.rating_count) || 0,
        createdAt: row.created_at,

        subscriptionStatus: row.subscription_status,
        subscriptionStartedAt: row.subscription_started_at,
        subscriptionExpiresAt: row.subscription_expires_at,
        referralCode: row.referral_code || "",
        rideStats: {
            total: Number(row.rides_total) || 0,
            completed: Number(row.rides_completed) || 0,
            rejected: Number(row.rides_rejected) || 0,
            cancelled: Number(row.rides_cancelled) || 0
        }
    };
}


function formatRide(row) {
    return {
        id: Number(row.id),
        customerName: row.customer_name || "",
        customerPhone: row.customer_phone || "",
        pickup: row.pickup || "",
        destination: row.destination || "",
        price: Number(row.price) || 0,
        distance: Number(row.distance) || 0,
        carType: row.car_type || "normal",
        pickupLocation: row.pickup_location || null,
        destinationCoords: row.destination_coords || null,
        status: row.status || "pending",
        driverId: row.driver_id == null
            ? null
            : Number(row.driver_id),
        createdAt: row.created_at,
        updatedAt: row.updated_at || row.created_at,
        radarDispatch: row.radar_dispatch === true
    };
}

// ================= HOME =================

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ================= CUSTOMER =================

app.post("/api/customer", customerRegistrationLimiter, async (req, res) => {
    try {
        const name = String(req.body.name || "").trim();
        const phone = String(req.body.phone || "").trim();

        if (!validText(name) || !validText(phone)) {
            return res.status(400).json({
                success: false,
                message: "أدخل الاسم ورقم الهاتف"
            });
        }

        const result = await pool.query(
            `INSERT INTO customers (id, name, phone)
             VALUES ($1, $2, $3)
             ON CONFLICT (phone)
             DO UPDATE SET name = EXCLUDED.name
             RETURNING *`,
            [generateRecordId(), name, phone]
        );

        const row = result.rows[0];

        res.json({
            success: true,
            customer: {
                id: Number(row.id),
                name: row.name,
                phone: row.phone,
                createdAt: row.created_at
            }
        });
    } catch (error) {
        return sendError(res, error);
    }
});

// ================= CREATE RIDE =================

// يرسل الرادار الطلب إلى سائق واحد فقط في كل محاولة، مع قفل صف الرحلة.
async function advanceRideRadar(rideId) {
    const client = await pool.connect();
    let pushDriverId = null;
    let pushRide = null;
    let expiredDriverId = null;
    let searchExhausted = false;
    try {
        await client.query("BEGIN");
        const locked = await client.query(
            `SELECT r.id,r.status,r.pickup,r.destination,r.pickup_location,r.created_at,
                    rd.radius_km,rd.max_radius_km,rd.attempt_timeout_seconds,
                    rd.current_driver_id,rd.attempt_expires_at,rd.attempt_no,
                    rd.next_search_at,rd.finished
             FROM rides r JOIN ride_dispatch rd ON rd.ride_id=r.id
             WHERE r.id=$1 AND rd.enabled=TRUE FOR UPDATE OF r,rd`,
            [String(rideId)]
        );
        if (!locked.rowCount) { await client.query("COMMIT"); return; }
        const ride=locked.rows[0];
        if (ride.finished || ride.status!=="pending") { await client.query("COMMIT"); return; }

        if (ride.current_driver_id!=null && ride.attempt_expires_at &&
            new Date(ride.attempt_expires_at).getTime()<=Date.now()) {
            expiredDriverId=String(ride.current_driver_id);
            await client.query(
                `UPDATE ride_dispatch_attempts SET status='expired',responded_at=NOW()
                 WHERE ride_id=$1 AND driver_id=$2 AND status='sent'`,
                [String(rideId),expiredDriverId]
            );
            await client.query(
                `UPDATE rides SET driver_id=NULL,price=0
                 WHERE id=$1 AND status='pending' AND driver_id=$2`,
                [String(rideId),expiredDriverId]
            );
            await client.query(
                `UPDATE ride_dispatch SET current_driver_id=NULL,attempt_expires_at=NULL,
                 next_search_at=NOW(),updated_at=NOW() WHERE ride_id=$1`,
                [String(rideId)]
            );
            ride.current_driver_id=null;
            ride.attempt_expires_at=null;
        }
        if (ride.current_driver_id!=null && ride.attempt_expires_at) {
            await client.query("COMMIT");
            if (expiredDriverId) await sendDriverPush(expiredDriverId,"انتهت مهلة طلب الرادار","انتقل طلب الزبون إلى سائق آخر.",{event:"radar_expired",rideId:String(rideId)});
            return;
        }
        if (ride.next_search_at && new Date(ride.next_search_at).getTime()>Date.now()) {
            await client.query("COMMIT");
            if (expiredDriverId) await sendDriverPush(expiredDriverId,"انتهت مهلة طلب الرادار","انتقل طلب الزبون إلى سائق آخر.",{event:"radar_expired",rideId:String(rideId)});
            return;
        }

        const candidate=await client.query(
            `SELECT d.id
             FROM drivers d
             WHERE d.online=TRUE AND d.subscription_status='active'
               AND (d.subscription_expires_at IS NULL OR d.subscription_expires_at>NOW())
               AND d.latitude BETWEEN -90 AND 90 AND d.longitude BETWEEN -180 AND 180
               AND d.location_updated_at>=NOW()-INTERVAL '5 minutes'
               AND NOT EXISTS (SELECT 1 FROM rides busy WHERE busy.driver_id=d.id AND busy.status IN ('accepted','started'))
               AND NOT EXISTS (SELECT 1 FROM ride_dispatch_attempts tried WHERE tried.ride_id=$3 AND tried.driver_id=d.id)
               AND NOT EXISTS (SELECT 1 FROM driver_hidden_rides hidden WHERE hidden.ride_id=$3 AND hidden.driver_id=d.id)
               AND (6371*ACOS(LEAST(1,GREATEST(-1,
                    COS(RADIANS($1::double precision))*COS(RADIANS(d.latitude))
                    *COS(RADIANS(d.longitude)-RADIANS($2::double precision))
                    +SIN(RADIANS($1::double precision))*SIN(RADIANS(d.latitude))
               ))))<=$4
             ORDER BY (6371*ACOS(LEAST(1,GREATEST(-1,
                    COS(RADIANS($1::double precision))*COS(RADIANS(d.latitude))
                    *COS(RADIANS(d.longitude)-RADIANS($2::double precision))
                    +SIN(RADIANS($1::double precision))*SIN(RADIANS(d.latitude))
               )))) ASC,d.id ASC
             LIMIT 1 FOR UPDATE OF d SKIP LOCKED`,
            [Number(ride.pickup_location && ride.pickup_location.lat),
             Number(ride.pickup_location && ride.pickup_location.lng),
             String(rideId),Number(ride.radius_km)]
        );

        if (!candidate.rowCount) {
            if (Number(ride.radius_km) >= Number(ride.max_radius_km) &&
                (Number(ride.attempt_no) > 0 || Date.now() - new Date(ride.created_at).getTime() >= 90000)) {
                await client.query(
                    `UPDATE ride_dispatch SET finished=TRUE,current_driver_id=NULL,
                     attempt_expires_at=NULL,updated_at=NOW() WHERE ride_id=$1`,
                    [String(rideId)]
                );
                searchExhausted = true;
            } else {
                await client.query(
                    `UPDATE ride_dispatch SET radius_km=LEAST(max_radius_km,radius_km+3),
                     next_search_at=NOW()+INTERVAL '5 seconds',updated_at=NOW() WHERE ride_id=$1`,
                    [String(rideId)]
                );
            }
            await client.query("COMMIT");
            if (expiredDriverId) await sendDriverPush(expiredDriverId,"انتهت مهلة طلب الرادار","انتقل طلب الزبون إلى سائق آخر.",{event:"radar_expired",rideId:String(rideId)});
            if (searchExhausted) await sendCustomerPush(String(rideId),"لم نعثر على سائق متاح","بحث رادار أوطو في النطاق القريب ولم يجد سائقاً آخر متاحاً. يمكنك إنشاء طلب جديد.",{event:"radar_no_driver",rideId:String(rideId)});
            return;
        }

        const driverId=String(candidate.rows[0].id);
        const attemptNo=Number(ride.attempt_no||0)+1;
        const assigned=await client.query(
            `UPDATE rides SET driver_id=$2 WHERE id=$1 AND status='pending' AND driver_id IS NULL RETURNING id`,
            [String(rideId),driverId]
        );
        if (!assigned.rowCount) { await client.query("COMMIT"); return; }
        await client.query(
            `INSERT INTO ride_dispatch_attempts(ride_id,driver_id,attempt_no,status,expires_at)
             VALUES($1,$2,$3,'sent',NOW()+make_interval(secs=>$4))`,
            [String(rideId),driverId,attemptNo,Number(ride.attempt_timeout_seconds||20)]
        );
        await client.query(
            `UPDATE ride_dispatch SET current_driver_id=$2,attempt_no=$3,
             attempt_expires_at=NOW()+make_interval(secs=>$4),
             next_search_at=NOW()+make_interval(secs=>$4),updated_at=NOW() WHERE ride_id=$1`,
            [String(rideId),driverId,attemptNo,Number(ride.attempt_timeout_seconds||20)]
        );
        pushDriverId=driverId;
        pushRide=ride;
        await client.query("COMMIT");
    } catch(error) {
        try { await client.query("ROLLBACK"); } catch (_) {}
        throw error;
    } finally { client.release(); }

    if (expiredDriverId) await sendDriverPush(expiredDriverId,"انتهت مهلة طلب الرادار","انتقل طلب الزبون إلى سائق آخر.",{event:"radar_expired",rideId:String(rideId)});
    if (pushDriverId && pushRide) {
        await sendDriverPush(pushDriverId,"طلب رحلة جديد من رادار أوطو",
            String(pushRide.pickup||"")+" ← "+String(pushRide.destination||"")+" — لديك 20 ثانية للرد.",
            {event:"new_ride",rideId:String(rideId),source:"radar"});
    }
}

let radarDispatchSweepRunning = false;
async function processPendingRideRadars() {
    if (radarDispatchSweepRunning) return;
    radarDispatchSweepRunning = true;
    try {
        const pending = await pool.query(
            `SELECT r.id
             FROM rides r
             INNER JOIN ride_dispatch rd ON rd.ride_id=r.id
             WHERE r.status='pending' AND rd.enabled=TRUE AND rd.finished=FALSE
               AND rd.next_search_at<=NOW()
               AND (rd.current_driver_id IS NULL OR rd.attempt_expires_at IS NULL OR rd.attempt_expires_at<=NOW())
             ORDER BY r.created_at ASC
             LIMIT 30`
        );
        for (const row of pending.rows) {
            try { await advanceRideRadar(String(row.id)); }
            catch (error) { console.error("Radar dispatch failed for ride", row.id, error.message); }
        }
    } catch (error) {
        console.error("Radar dispatch sweep failed:", error.message);
    } finally {
        radarDispatchSweepRunning = false;
    }
}

app.post("/api/rides", rideCreationLimiter, async (req, res) => {
    try {
        const {
            customerName,
            customerPhone,
            pickup,
            destination,
            price,
            distance,
            carType,
            pickupLocation,
            destinationCoords,
            targetDriverId,
            radarMode
        } = req.body;

        if (
            !validText(customerName) ||
            !validText(customerPhone) ||
            !validText(pickup) ||
            !validText(destination)
        ) {
            return res.status(400).json({
                success: false,
                message: "أكمل جميع المعلومات"
            });
        }

        const numericDistance = Number(distance);
        const normalizedCarType = carType === "comfort" ? "comfort" : "normal";

        if (
            !Number.isFinite(numericDistance) ||
            numericDistance <= 0 ||
            numericDistance > 300 ||
            !validCoordinatePair(pickupLocation) ||
            !validCoordinatePair(destinationCoords)
        ) {
            return res.status(400).json({
                success: false,
                message: "المسافة أو إحداثيات الرحلة غير صحيحة. أعد تحديد الموقع والوجهة."
            });
        }

        const requestedDriverId = targetDriverId == null || targetDriverId === ""
            ? null
            : String(targetDriverId);

        if (radarMode === true && requestedDriverId !== null) {
            return res.status(400).json({ success: false, message: "لا يمكن الجمع بين الرادار واختيار سائق محدد." });
        }

        if (requestedDriverId !== null && !validId(requestedDriverId)) {
            return res.status(400).json({
                success: false,
                message: "السائق المختار غير صحيح"
            });
        }

        if (requestedDriverId !== null) {
            const eligibleDriver = await pool.query(
                `SELECT id
                 FROM drivers
                 WHERE id = $1
                   AND online = TRUE
                   AND subscription_status = 'active'
                   AND (subscription_expires_at IS NULL OR subscription_expires_at > NOW())
                   /* Last known position is sufficient to notify the selected online driver. */
                   AND latitude IS NOT NULL
                   AND longitude IS NOT NULL
                   AND location_updated_at >= NOW() - INTERVAL '60 seconds'
                   AND (
                       6371 * ACOS(
                           LEAST(1, GREATEST(-1,
                               COS(RADIANS($2))
                               * COS(RADIANS(latitude))
                               * COS(RADIANS(longitude) - RADIANS($3))
                               + SIN(RADIANS($2))
                               * SIN(RADIANS(latitude))
                           ))
                       )
                   ) <= 15
                 LIMIT 1`,
                [requestedDriverId, Number(pickupLocation.lat), Number(pickupLocation.lng)]
            );

            if (!eligibleDriver.rowCount) {
                return res.status(409).json({
                    success: false,
                    message: "السائق لم يعد متاحاً أو ابتعد عن موقعك. اختر سيارة قريبة أخرى."
                });
            }
        }

        // لا يوجد سعر تقديري عند إنشاء الطلب؛ السائق وحده يرسل عرض السعر.
        const initialPrice = 0;

        const customerPhoneClean = String(customerPhone).trim();
        const customerNameClean = String(customerName).trim();

        await pool.query(
            `INSERT INTO customers (id, name, phone)
             VALUES ($1, $2, $3)
             ON CONFLICT (phone)
             DO UPDATE SET name = EXCLUDED.name`,
            [generateRecordId(), customerNameClean, customerPhoneClean]
        );

        const id = generateRecordId();
        const trackingToken = crypto.randomBytes(32).toString("hex");
        const trackingTokenHash = hashSessionToken(trackingToken);

        const result = await pool.query(
            `INSERT INTO rides (
                id, customer_name, customer_phone,
                pickup, destination, price, distance,
                car_type, pickup_location, destination_coords,
                tracking_token_hash, driver_id
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             RETURNING *`,
            [
                id,
                customerNameClean,
                customerPhoneClean,
                String(pickup).trim(),
                String(destination).trim(),
                initialPrice,
                numericDistance,
                normalizedCarType,
                pickupLocation,
                destinationCoords,
                trackingTokenHash,
                requestedDriverId
            ]
        );

        if (radarMode === true) {
            await pool.query(
                `INSERT INTO ride_dispatch(ride_id,enabled,radius_km,max_radius_km,attempt_timeout_seconds)
                 VALUES($1,TRUE,2,15,20)`,
                [String(id)]
            );
        }

        if (radarMode !== true) {
        const driverTokens = await pool.query(
            `SELECT p.token
             FROM driver_push_tokens p
             INNER JOIN drivers d ON d.id = p.driver_id
             WHERE d.online = TRUE
               AND d.subscription_status = 'active'
               AND (d.subscription_expires_at IS NULL OR d.subscription_expires_at > NOW())
               /* Do not suppress push alerts just because the driver app is in the background. */
               AND d.latitude IS NOT NULL AND d.longitude IS NOT NULL
               /* A locked Android screen may pause WebView GPS updates. Keep using the last
                  trusted location for push targeting while the driver remains online. */
               AND ($1::text IS NULL OR d.id::text = $1)
               AND (
                   6371 * ACOS(LEAST(1, GREATEST(-1,
                       COS(RADIANS($2)) * COS(RADIANS(d.latitude))
                       * COS(RADIANS(d.longitude) - RADIANS($3))
                       + SIN(RADIANS($2)) * SIN(RADIANS(d.latitude))
                   )))
               ) <= 15`,
            [requestedDriverId, Number(pickupLocation.lat), Number(pickupLocation.lng)]
        );
        await sendPushToTokens(
            driverTokens.rows.map(row => row.token),
            "طلب رحلة جديد",
            String(pickup).trim() + " ← " + String(destination).trim(),
            { event: "new_ride", rideId: String(id) }
        );
        }

        res.json({
            success: true,
            ride: formatRide(result.rows[0]),
            trackingToken
        });
    } catch (error) {
        return sendError(res, error);
    }
});

// تسجيل رمز إشعارات السائق بعد التحقق من جلسة الدخول.
app.post("/api/driver/push-token", async (req, res) => {
    try {
        const authHeader = req.get("authorization") || "";
        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({ success: false, message: "يرجى تسجيل الدخول كسائق" });
        }
        const driver = await getDriverFromSession(authHeader.slice(7));
        if (!driver) return res.status(401).json({ success: false, message: "جلسة الدخول غير صالحة" });
        const token = req.body && req.body.token;
        if (typeof token !== "string" || token.length < 80 || token.length > 4096) {
            return res.status(400).json({ success: false, message: "رمز الإشعارات غير صالح" });
        }
        await pool.query(
            `INSERT INTO driver_push_tokens (token, driver_id)
             VALUES ($1, $2)
             ON CONFLICT (token) DO UPDATE
             SET driver_id = EXCLUDED.driver_id, updated_at = NOW()`,
            [token, String(driver.id)]
        );
        return res.json({ success: true });
    } catch (error) {
        return sendError(res, error);
    }
});

// ================= GET RIDES FOR DRIVER =================

app.get("/api/rides", async (req, res) => {
    try {

        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول كسائق",
                rides: []
            });
        }

        const token = authHeader.slice(7);

        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة",
                rides: []
            });
        }

        const driverId = String(driver.id);

        const result = await pool.query(
            
`SELECT
     EXISTS (
         SELECT 1 FROM ride_dispatch rd
         WHERE rd.ride_id = r.id AND rd.enabled = TRUE AND rd.finished = FALSE
     ) AS radar_dispatch,
     r.*
 FROM rides AS r
 WHERE (
     (
         r.status = 'pending'
         AND (
             r.driver_id = $1
             OR (
                 r.driver_id IS NULL
                 AND NOT EXISTS (
                     SELECT 1 FROM ride_dispatch rd
                     WHERE rd.ride_id = r.id AND rd.enabled = TRUE AND rd.finished = FALSE
                 )
                 AND EXISTS (
                     SELECT 1
                     FROM drivers AS d
                     WHERE d.id = $1
                       AND d.online = TRUE
                       AND d.subscription_status = 'active'
                       AND (d.subscription_expires_at IS NULL OR d.subscription_expires_at > NOW())
                       AND d.latitude IS NOT NULL
                       AND d.longitude IS NOT NULL
                       AND d.location_updated_at >= NOW() - INTERVAL '60 seconds'
                       AND (
                           6371 * ACOS(LEAST(1, GREATEST(-1,
                               COS(RADIANS(d.latitude))
                               * COS(RADIANS((r.pickup_location->>'lat')::double precision))
                               * COS(RADIANS((r.pickup_location->>'lng')::double precision) - RADIANS(d.longitude))
                               + SIN(RADIANS(d.latitude))
                               * SIN(RADIANS((r.pickup_location->>'lat')::double precision))
                           )))
                       ) <= 15
                 )
             )
         )
     )
     OR (
         r.driver_id = $1
         AND r.status IN ('offered', 'accepted', 'started', 'rejected', 'cancelled')
     )
 )
 AND (
     r.status NOT IN ('rejected', 'cancelled')
     OR r.updated_at >= NOW() - INTERVAL '15 minutes'
 )
 AND NOT EXISTS (
     SELECT 1 FROM driver_hidden_rides AS hidden
     WHERE hidden.driver_id = $1 AND hidden.ride_id = r.id
 )
 ORDER BY r.created_at DESC`
,
            [driverId]
        );

        return res.json({
            success: true,
            rides: result.rows.map(formatRide)
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// حذف الطلبات المسندة إلى السائق الحالي فقط، مع حماية الرحلات المقبولة والجارية.
app.delete("/api/driver/requests/:id", async (req, res) => {
    try {
        const authHeader=req.get("authorization")||"";
        if(!authHeader.startsWith("Bearer ")) return res.status(401).json({success:false,message:"يرجى تسجيل الدخول كسائق"});
        const driver=await getDriverFromSession(authHeader.slice(7));
        if(!driver) return res.status(401).json({success:false,message:"جلسة الدخول غير صالحة"});
        const id=String(req.params.id||"");
        if(!/^\d+$/.test(id)) return res.status(400).json({success:false,message:"رقم الطلب غير صحيح"});
        const rideResult=await pool.query("SELECT id,driver_id,status FROM rides WHERE id=$1",[id]);
        if(!rideResult.rowCount) return res.status(404).json({success:false,message:"الطلب غير موجود."});
        const ride=rideResult.rows[0];
        const dispatch=await pool.query("SELECT enabled,finished FROM ride_dispatch WHERE ride_id=$1",[id]);
        if(dispatch.rowCount && dispatch.rows[0].enabled && !dispatch.rows[0].finished &&
           ["pending","offered"].includes(ride.status) && String(ride.driver_id)===String(driver.id)){
            const client=await pool.connect();
            try{
                await client.query("BEGIN");
                const locked=await client.query("SELECT status,driver_id FROM rides WHERE id=$1 FOR UPDATE",[id]);
                if(!locked.rowCount || !["pending","offered"].includes(locked.rows[0].status) ||
                   String(locked.rows[0].driver_id)!==String(driver.id)){
                    await client.query("ROLLBACK");
                    return res.status(409).json({success:false,message:"لم يعد هذا الطلب مسنداً إليك."});
                }
                await client.query(
                    `UPDATE ride_dispatch_attempts SET status='rejected',responded_at=NOW()
                     WHERE ride_id=$1 AND driver_id=$2 AND status IN ('sent','offered')`,
                    [id,String(driver.id)]
                );
                await client.query("UPDATE rides SET status='pending',driver_id=NULL,price=0 WHERE id=$1 AND status IN ('pending','offered')",[id]);
                await client.query(
                    `UPDATE ride_dispatch SET current_driver_id=NULL,attempt_expires_at=NULL,
                     next_search_at=NOW(),updated_at=NOW()
                     WHERE ride_id=$1 AND enabled=TRUE AND finished=FALSE`,
                    [id]
                );
                await client.query("COMMIT");
            }catch(error){try{await client.query("ROLLBACK");}catch(_){}throw error;}
            finally{client.release();}
            await sendCustomerPush(id,"السائق اعتذر عن الطلب","رادار أوطو يبحث الآن عن السائق التالي.",{event:"radar_driver_declined",rideId:id});
            return res.json({success:true,radarDeclined:true,message:"تم إرسال اعتذارك، وسيبحث الرادار عن سائق آخر."});
        }
        if(ride.status==="pending" && ride.driver_id===null){
            await pool.query(
                "INSERT INTO driver_hidden_rides(driver_id,ride_id) VALUES($1,$2) ON CONFLICT(driver_id,ride_id) DO NOTHING",
                [String(driver.id),id]
            );
            return res.json({success:true,hidden:true,deletedCount:1,message:"تم إخفاء الطلب من قائمتك فقط."});
        }
        const result=await pool.query("DELETE FROM rides WHERE id=$1 AND driver_id=$2 AND status IN ('pending','offered','rejected','cancelled') RETURNING id",[id,String(driver.id)]);
        if(!result.rowCount) return res.status(409).json({success:false,message:"لا يمكن حذف هذا الطلب؛ قد لا يكون تابعاً لحسابك أو أن الرحلة بدأت بالفعل."});
        return res.json({success:true,deletedCount:result.rowCount,message:"تم حذف الطلب من حسابك."});
    }catch(error){return sendError(res,error);}
});

// ================= END GET RIDES =================

// ================= DRIVER COMPLETED RIDES =================

app.get("/api/driver/completed-rides", async (req, res) => {
    try {
        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول كسائق",
                rides: []
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة",
                rides: []
            });
        }

        const result = await pool.query(
            `SELECT *
             FROM rides
             WHERE driver_id = $1
               AND status IN ('completed','rejected','cancelled')
             ORDER BY created_at DESC
             LIMIT 200`,
            [String(driver.id)]
        );

        return res.json({
            success: true,
            rides: result.rows.map(formatRide)
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END DRIVER COMPLETED RIDES =================


// حذف سجل الرحلات المكتملة للسائق الحالي فقط.
app.delete("/api/driver/completed-rides", async (req, res) => {
    try {
        const authHeader = req.get("authorization") || "";
        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول كسائق"
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);
        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة"
            });
        }

        const requestedIds = req.body && req.body.ids;
        let result;
        if (requestedIds !== undefined) {
            if (!Array.isArray(requestedIds) || requestedIds.length === 0 ||
                requestedIds.length > 100 ||
                requestedIds.some(id => !validId(String(id)))) {
                return res.status(400).json({ success: false, message: "قائمة الرحلات المحددة غير صحيحة" });
            }
            const ids = [...new Set(requestedIds.map(id => String(id)))];
            result = await pool.query(
                `DELETE FROM rides
                 WHERE driver_id = $1 AND status IN ('completed','rejected','cancelled')
                   AND id = ANY($2::bigint[]) RETURNING id`,
                [String(driver.id), ids]
            );
        } else {
            result = await pool.query(
                `DELETE FROM rides WHERE driver_id = $1 AND status IN ('completed','rejected','cancelled')`,
                [String(driver.id)]
            );
        }

        return res.json({
            success: true,
            deletedCount: result.rowCount || 0,
            message: "تم حذف سجل الرحلات المكتملة"
        });
    } catch (error) {
        return sendError(res, error);
    }
});

 // ================= REGISTER DRIVER =================

app.post("/api/driver", driverRegistrationLimiter, async (req, res) => {
    try {
        const name = String(req.body.name || "").trim();
        const phone = String(req.body.phone || "").trim();
        const password = req.body.password;
        const car = String(req.body.car || "").trim();
        const plate = String(req.body.plate || "").trim();
        const color = String(req.body.color || "").trim();
        const municipality = String(req.body.municipality || "").trim() || null;
        const gender = String(req.body.gender || "").trim();
        const referralCode = String(req.body.referralCode || "").trim().toUpperCase();
        if (referralCode && !/^AUTO[A-Z0-9]{8}$/.test(referralCode)) {
            return res.status(400).json({ success:false, message:"كود الدعوة غير صحيح." });
        }

        if (!name || !phone || !car || !plate || !color || color.length > 40 || !["male","female"].includes(gender)) {
            return res.status(400).json({
                success: false,
                message: "أكمل معلومات السائق"
            });
        }

        if (
            typeof password !== "string" ||
            password.length < 8 ||
            password.length > 128
        ) {
            return res.status(400).json({
                success: false,
                message: "كلمة المرور يجب أن تكون بين 8 و128 حرفاً"
            });
        }

        const existing = await pool.query(
            "SELECT id FROM drivers WHERE phone = $1",
            [phone]
        );

        if (existing.rowCount) {
            return res.status(409).json({
                success: false,
                message: "رقم الهاتف مسجل من قبل. يرجى تسجيل الدخول أو تفعيل الحساب القديم."
            });
        }

        let inviter = null;
        if (referralCode) {
            const foundInviter = await pool.query(
                `SELECT id FROM drivers
                 WHERE referral_code=$1 AND subscription_status='active'
                   AND (subscription_expires_at IS NULL OR subscription_expires_at>NOW())
                 LIMIT 1`, [referralCode]
            );
            if (!foundInviter.rowCount) return res.status(400).json({
                success:false, message:"كود الدعوة غير موجود أو صاحبه لا يملك اشتراكاً نشطاً."
            });
            inviter = foundInviter.rows[0];
        }
        const newReferralCode = "AUTO" + crypto.randomBytes(4).toString("hex").toUpperCase();
        const passwordHash = await hashPassword(password);
        const initialStatus = inviter ? "active" : "pending";
        const result = await pool.query(
            `INSERT INTO drivers
             (id,name,phone,car,plate,color,municipality,gender,password_hash,
              subscription_status,subscription_started_at,subscription_expires_at,referral_code,online)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
                     CASE WHEN $11 THEN NOW() ELSE NULL END,
                     CASE WHEN $11 THEN NOW()+INTERVAL '7 days' ELSE NULL END,
                     $12,FALSE)
             RETURNING *`,
            [generateRecordId(),name,phone,car,plate,color,municipality,gender,passwordHash,
             initialStatus,Boolean(inviter),newReferralCode]
        );
        if (inviter) {
            await pool.query(
                `INSERT INTO driver_referrals(inviter_driver_id,referred_driver_id,referral_code)
                 VALUES($1,$2,$3)`,
                [String(inviter.id),String(result.rows[0].id),referralCode]
            );
        }
        const session = await createDriverSession(result.rows[0].id);

        // أبلغ الإدارة فور تسجيل حساب جديد؛ لا نؤخر رد التسجيل إذا تعذر الإرسال.
        void sendAdminPush(
            "🚕 تسجيل سائق جديد في أوطو",
            "السائق " + name + " (" + phone + ") سجّل حساباً جديداً وينتظر موافقتك.",
            { event: "driver_registration", driverId: String(result.rows[0].id), target: "admin" }
        );

return res.json({
    success:true,
    driver:formatDriver(result.rows[0]),
    token:session.token,
    expiresAt:session.expiresAt
});

    } catch (error) {

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "رقم الهاتف مسجل من قبل"
            });
        }

        return sendError(res, error);
    }
});


 // ================= DRIVER LOGIN =================

app.post("/api/driver/login", driverLoginLimiter, async (req, res) => {

    try{

        const phone = String(req.body.phone || "").trim();
        const password = req.body.password;

        if(
            !phone ||
            typeof password !== "string" ||
            password.length < 1 ||
            password.length > 128
        ){

            return res.status(400).json({
                success: false,
                message: "أدخل رقم الهاتف وكلمة المرور"
            });

        }

        const result = await pool.query(
            `SELECT *
             FROM drivers
             WHERE phone = $1`,
            [phone]
        );

        if(!result.rowCount){

            return res.status(401).json({
                success: false,
                message: "رقم الهاتف أو كلمة المرور غير صحيحة"
            });

        }

        const driverRow = result.rows[0];

        // الحسابات القديمة تحتاج تفعيل كلمة المرور
        if(!driverRow.password_hash){

            return res.status(403).json({
                success: false,
                message: "حسابك قديم ويحتاج تفعيل كلمة المرور من الإدارة"
            });

        }

        const passwordValid = await verifyPassword(
            password,
            driverRow.password_hash
        );

        if(!passwordValid){

            return res.status(401).json({
                success: false,
                message: "رقم الهاتف أو كلمة المرور غير صحيحة"
            });

        }

        const session = await createDriverSession(
            driverRow.id
        );

        return res.json({
            success: true,
            driver: formatDriver(driverRow),
            token: session.token,
            expiresAt: session.expiresAt
        });

    }catch(error){

        return sendError(res, error);

    }

});

// ================= END DRIVER LOGIN =================
// ================= DRIVER SESSION =================

app.get("/api/driver/me", async (req, res) => {
    try {
        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير موجودة"
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "انتهت صلاحية الجلسة، يرجى تسجيل الدخول"
            });
        }

        return res.json({
            success: true,
            driver
        });

    } catch (error) {
        return sendError(res, error);
    }
});

app.get("/api/driver/referrals", async (req,res) => {
    try {
        const auth=req.get("authorization")||"";
        if(!auth.startsWith("Bearer ")) return res.status(401).json({success:false,message:"يرجى تسجيل الدخول كسائق"});
        const driver=await getDriverFromSession(auth.slice(7));
        if(!driver) return res.status(401).json({success:false,message:"جلسة الدخول غير صالحة"});
        const [summary,items]=await Promise.all([
            pool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER(WHERE status='pending')::int pending,
                COUNT(*) FILTER(WHERE status='rewarded')::int rewarded,
                COALESCE(SUM(reward_days) FILTER(WHERE status='rewarded'),0)::int reward_days
                FROM driver_referrals WHERE inviter_driver_id=$1`,[String(driver.id)]),
            pool.query(`SELECT d.name,r.status,r.reward_days,r.created_at
                FROM driver_referrals r JOIN drivers d ON d.id=r.referred_driver_id
                WHERE r.inviter_driver_id=$1 ORDER BY r.created_at DESC LIMIT 100`,[String(driver.id)])
        ]);
        return res.json({success:true,referralCode:driver.referralCode||"",summary:summary.rows[0],referrals:items.rows});
    } catch(error) { return sendError(res,error); }
});

app.put("/api/driver/profile", async (req, res) => {
    try {
        const authHeader=req.get("authorization")||"";
        if(!authHeader.startsWith("Bearer ")) return res.status(401).json({success:false,message:"يرجى تسجيل الدخول كسائق"});
        const driver=await getDriverFromSession(authHeader.slice(7));
        if(!driver) return res.status(401).json({success:false,message:"جلسة الدخول غير صالحة"});
        const name=String(req.body.name||"").trim(),phone=String(req.body.phone||"").trim();
        const car=String(req.body.car||"").trim(),plate=String(req.body.plate||"").trim();
        if(!name||name.length>100||!/^0[0-9]{9}$/.test(phone)||!car||car.length>120||!plate||plate.length>40)
            return res.status(400).json({success:false,message:"تحقق من الاسم ورقم الهاتف ومعلومات المركبة."});
        const result=await pool.query("UPDATE drivers SET name=$1,phone=$2,car=$3,plate=$4 WHERE id=$5 RETURNING *",[name,phone,car,plate,String(driver.id)]);
        return res.json({success:true,driver:formatDriver(result.rows[0]),message:"تم تحديث معلومات حسابك."});
    } catch(error) {
        if(error.code==="23505") return res.status(409).json({success:false,message:"رقم الهاتف مستعمل في حساب آخر."});
        return sendError(res,error);
    }
});

app.put("/api/driver/password", async (req, res) => {
    try {
        const authHeader=req.get("authorization")||"";
        if(!authHeader.startsWith("Bearer ")) return res.status(401).json({success:false,message:"يرجى تسجيل الدخول كسائق"});
        const driver=await getDriverFromSession(authHeader.slice(7));
        if(!driver) return res.status(401).json({success:false,message:"جلسة الدخول غير صالحة"});
        const currentPassword=req.body.currentPassword,newPassword=req.body.newPassword;
        if(typeof currentPassword!=="string"||typeof newPassword!=="string"||newPassword.length<8||newPassword.length>128)
            return res.status(400).json({success:false,message:"كلمة المرور الجديدة يجب أن تكون بين 8 و128 حرفاً."});
        const stored=await pool.query("SELECT password_hash FROM drivers WHERE id=$1",[String(driver.id)]);
        if(!stored.rowCount||!await verifyPassword(currentPassword,stored.rows[0].password_hash))
            return res.status(401).json({success:false,message:"كلمة المرور الحالية غير صحيحة."});
        const passwordHash=await hashPassword(newPassword);
        await pool.query("UPDATE drivers SET password_hash=$1 WHERE id=$2",[passwordHash,String(driver.id)]);
        return res.json({success:true,message:"تم تغيير كلمة المرور بنجاح."});
    } catch(error) { return sendError(res,error); }
});


// ================= END DRIVER SESSION =================
// ================= DRIVER LOGOUT =================

app.post("/api/driver/logout", async (req, res) => {
    let client;
    try {
        const authHeader = req.get("authorization") || "";
        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير موجودة"
            });
        }

        const token = authHeader.slice(7);
        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(401).json({
                success: false,
                message: "رمز الجلسة غير صالح"
            });
        }

        const tokenHash = hashSessionToken(token);
        client = await pool.connect();
        await client.query("BEGIN");

        const sessionResult = await client.query(
            `SELECT driver_id
             FROM driver_sessions
             WHERE token_hash = $1
               AND expires_at > NOW()
             FOR UPDATE`,
            [tokenHash]
        );

        if (!sessionResult.rowCount) {
            await client.query("ROLLBACK");
            return res.status(401).json({
                success: false,
                message: "انتهت جلسة الدخول. سجل الدخول من جديد."
            });
        }

        const driverId = String(sessionResult.rows[0].driver_id);
        const activeRide = await client.query(
            `SELECT id
             FROM rides
             WHERE driver_id = $1
               AND status IN ('accepted', 'started')
             LIMIT 1
             FOR UPDATE`,
            [driverId]
        );

        if (activeRide.rowCount) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "لا يمكنك تسجيل الخروج أثناء وجود رحلة مقبولة أو جارية. أنهِ الرحلة أولاً حفاظاً على سلامتك وسلامة الزبون."
            });
        }

        await client.query(
            `UPDATE drivers
             SET online = FALSE,
                 latitude = NULL,
                 longitude = NULL,
                 location_updated_at = NULL
             WHERE id = $1`,
            [driverId]
        );

        await client.query(
            "DELETE FROM driver_sessions WHERE token_hash = $1",
            [tokenHash]
        );

        await client.query("COMMIT");
        return res.json({
            success: true,
            message: "تم تسجيل الخروج بنجاح"
        });
    } catch (error) {
        if (client) {
            try { await client.query("ROLLBACK"); }
            catch (rollbackError) { console.error("Driver logout rollback error:", rollbackError); }
        }
        return sendError(res, error);
    } finally {
        if (client) client.release();
    }
});

// ================= END DRIVER LOGOUT =================
// ================= DRIVER STATUS =================

app.post("/api/driver/status", async (req, res) => {
    try {

        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول من جديد"
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة"
            });
        }

        const { online } = req.body;

        if (typeof online !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "حالة السائق غير صحيحة"
            });
        }

        
        if (online === true) {
            const subscription = await pool.query(
                `SELECT subscription_status, subscription_expires_at
                 FROM drivers
                 WHERE id = $1`,
                [String(driver.id)]
            );

            const sub = subscription.rows[0];

                        if (
                !sub ||
                sub.subscription_status !== "active" ||
                (
                    sub.subscription_expires_at &&
                    new Date(sub.subscription_expires_at) <= new Date()
                )
            ) {
                return res.status(403).json({
                    success: false,
                    message: "اشتراكك غير مفعل أو انتهت صلاحيته. يرجى التواصل مع الإدارة."
                });
            }
        }

        
        const result = await pool.query(
    `UPDATE drivers
     SET online = $1,
         latitude = CASE
             WHEN $1 = TRUE THEN NULL
             WHEN NOT EXISTS (
                 SELECT 1 FROM rides
                 WHERE rides.driver_id = drivers.id
                   AND rides.status IN ('accepted', 'started')
             ) THEN NULL
             ELSE latitude
         END,
         longitude = CASE
             WHEN $1 = TRUE THEN NULL
             WHEN NOT EXISTS (
                 SELECT 1 FROM rides
                 WHERE rides.driver_id = drivers.id
                   AND rides.status IN ('accepted', 'started')
             ) THEN NULL
             ELSE longitude
         END,
         location_updated_at = CASE
             WHEN $1 = TRUE THEN NULL
             WHEN NOT EXISTS (
                 SELECT 1 FROM rides
                 WHERE rides.driver_id = drivers.id
                   AND rides.status IN ('accepted', 'started')
             ) THEN NULL
             ELSE location_updated_at
         END
     WHERE id = $2
     RETURNING *`,
    [online, String(driver.id)]
);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "السائق غير موجود"
            });
        }

        return res.json({
            success: true,
            driver: formatDriver(result.rows[0])
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END DRIVER STATUS =================

// ================= DRIVER LOCATION UPDATE =================

app.post("/api/driver/location", async (req, res) => {
    try {

        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول من جديد"
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة"
            });
        }

        const latitude = Number(req.body.latitude);
        const longitude = Number(req.body.longitude);

        if (
            !Number.isFinite(latitude) ||
            !Number.isFinite(longitude) ||
            latitude < -90 ||
            latitude > 90 ||
            longitude < -180 ||
            longitude > 180
        ) {
            return res.status(400).json({
                success: false,
                message: "إحداثيات الموقع غير صحيحة"
            });
        }

        const result = await pool.query(
            `UPDATE drivers
             SET latitude = $1,
                 longitude = $2,
                 location_updated_at = NOW()
             WHERE id = $3
  AND (
      (
          online = TRUE
          AND subscription_status = 'active'
          AND (
              subscription_expires_at IS NULL
              OR subscription_expires_at > NOW()
          )
      )
      OR EXISTS (
          SELECT 1
          FROM rides
          WHERE rides.driver_id = drivers.id
            AND rides.status IN ('accepted', 'started')
      )
  )
RETURNING id`,
            [latitude, longitude, String(driver.id)]
        );

        if (!result.rowCount) {
            return res.status(403).json({
                success: false,
                message: "اشتراكك غير نشط أو يجب تفعيل حالة الاتصال أولاً"
            });
        }

        return res.json({
            success: true,
            message: "تم تحديث الموقع"
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END DRIVER LOCATION UPDATE =================

// ================= NEARBY DRIVERS =================


app.get("/api/drivers/nearby", async (req, res) => {
    try {

        const latitude = Number(req.query.latitude);
        const longitude = Number(req.query.longitude);
        if (
            !Number.isFinite(latitude) ||
            !Number.isFinite(longitude) ||
            latitude < -90 ||
            latitude > 90 ||
            longitude < -180 ||
            longitude > 180
        ) {
            return res.status(400).json({
                success: false,
                message: "موقع الزبون غير صحيح"
            });
        }

        const result = await pool.query(`
            SELECT
                id,
                name,
                car,
                color,
                gender,
                latitude,
                longitude,
                (SELECT ROUND(AVG(dr.rating)::numeric, 1)
                 FROM driver_ratings dr WHERE dr.driver_id = drivers.id) AS rating,
                (SELECT COUNT(*)
                 FROM driver_ratings dr WHERE dr.driver_id = drivers.id) AS rating_count,
                (
                    6371 * ACOS(
                        LEAST(1, GREATEST(-1,
                            COS(RADIANS($1))
                            * COS(RADIANS(latitude))
                            * COS(RADIANS(longitude) - RADIANS($2))
                            + SIN(RADIANS($1))
                            * SIN(RADIANS(latitude))
                        ))
                    )
                ) AS distance_km
            FROM drivers
            WHERE online = TRUE
  AND subscription_status = 'active'
  AND (
      subscription_expires_at IS NULL
      OR subscription_expires_at > NOW()
  )
  AND latitude IS NOT NULL
              AND longitude IS NOT NULL
              AND latitude BETWEEN -90 AND 90
              AND longitude BETWEEN -180 AND 180
              AND location_updated_at >= NOW() - INTERVAL '60 seconds'
              AND (
                  6371 * ACOS(
                      LEAST(1, GREATEST(-1,
                          COS(RADIANS($1))
                          * COS(RADIANS(latitude))
                          * COS(RADIANS(longitude) - RADIANS($2))
                          + SIN(RADIANS($1))
                          * SIN(RADIANS(latitude))
                      ))
                  )
              ) <= 15
            ORDER BY distance_km ASC
        `, [latitude, longitude]);

        return res.json({
            success: true,
            drivers: result.rows.map(row => ({
                id: Number(row.id),
                name: row.name,
                car: row.car,
                color: row.color || "",
                municipality: row.municipality || "",
                gender: row.gender || "male",
                latitude: Number(row.latitude),
                longitude: Number(row.longitude),
                rating: row.rating == null ? null : Number(row.rating),
                ratingCount: Number(row.rating_count) || 0,
                distanceKm: Number(row.distance_km)
            }))
        });

    } catch (error) {
        return sendError(res, error);
    }
});


// ================= END NEARBY DRIVERS =================

// ================= ACCEPT RIDE =================

app.post("/api/rides/:id/offer", async (req, res) => {
    try {
        const rideId = req.params.id;
        if (!validId(rideId)) return res.status(400).json({ success: false, message: "رقم الرحلة غير صحيح" });
        const authHeader = req.get("authorization") || "";
        if (!authHeader.startsWith("Bearer ")) return res.status(401).json({ success: false, message: "يرجى تسجيل الدخول كسائق" });
        const driver = await getDriverFromSession(authHeader.slice(7));
        if (!driver) return res.status(401).json({ success: false, message: "جلسة الدخول غير صالحة" });

        const driverId = String(driver.id);
        const proposedPrice = Number(req.body.price);
        if (!Number.isInteger(proposedPrice) || proposedPrice < 100 || proposedPrice > 100000) {
            return res.status(400).json({ success: false, message: "أدخل سعراً صحيحاً بين 100 و100000 دج" });
        }
        // لا نقبل عرض السعر إلا من سائق متصل باشتراك نشط وموقع حديث
        // وقريب من نقطة الانطلاق، مع احترام الطلب الموجه لسائق بعينه.
        const result = await pool.query(
            `UPDATE rides AS r
             SET status = 'offered', driver_id = $1, price = $2
             WHERE r.id = $3
               AND r.status = 'pending'
               AND (
                   r.driver_id = $1
                   OR (
                       r.driver_id IS NULL
                       AND NOT EXISTS (
                           SELECT 1 FROM ride_dispatch rd
                           WHERE rd.ride_id = r.id AND rd.enabled = TRUE AND rd.finished = FALSE
                       )
                   )
               )
               AND EXISTS (
                   SELECT 1
                   FROM drivers AS d
                   WHERE d.id = $1
                     AND d.online = TRUE
                     AND d.subscription_status = 'active'
                     AND (d.subscription_expires_at IS NULL OR d.subscription_expires_at > NOW())
                     AND d.latitude IS NOT NULL
                     AND d.longitude IS NOT NULL
                     AND d.location_updated_at >= NOW() - INTERVAL '5 minutes'
                     AND (
                         6371 * ACOS(LEAST(1, GREATEST(-1,
                             COS(RADIANS(d.latitude))
                             * COS(RADIANS((r.pickup_location->>'lat')::double precision))
                             * COS(RADIANS((r.pickup_location->>'lng')::double precision) - RADIANS(d.longitude))
                             + SIN(RADIANS(d.latitude))
                             * SIN(RADIANS((r.pickup_location->>'lat')::double precision))
                         )))
                     ) <= 15
               )
             RETURNING r.*`,
            [driverId, proposedPrice, rideId]
        );
        if (!result.rowCount) return res.status(409).json({
            success: false, message: "الطلب غير متاح لك، أو أنك بعيد عن موقع الانطلاق، أو يجب تحديث موقعك والاتصال بالإنترنت."
        });
        await pool.query(
            `UPDATE ride_dispatch_attempts SET status='offered',responded_at=NOW()
             WHERE ride_id=$1 AND driver_id=$2 AND status='sent'`,
            [rideId,driverId]
        );
        await pool.query(
            `UPDATE ride_dispatch SET attempt_expires_at=NULL,updated_at=NOW()
             WHERE ride_id=$1 AND current_driver_id=$2 AND finished=FALSE`,
            [rideId,driverId]
        );
        await sendCustomerPush(
            rideId,
            "عرض سعر جديد من السائق",
            "السعر المقترح: " + proposedPrice.toLocaleString("en-US") + " دج",
            { event: "ride_offer", rideId }
        );
        return res.json({ success: true, ride: formatRide(result.rows[0]) });
    } catch (error) {
        return sendError(res, error);
    }
});

// التحقق من رمز التتبع قبل السماح للزبون بالرد على السعر.
async function verifyRideTrackingToken(req, res) {
    const authHeader = req.get("authorization") || "";
    const trackingToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!/^[a-f0-9]{64}$/i.test(trackingToken)) {
        res.status(401).json({ success: false, message: "رابط التتبع غير صالح" });
        return false;
    }
    const result = await pool.query(
        "SELECT tracking_token_hash FROM rides WHERE id = $1",
        [req.params.id]
    );
    if (!result.rowCount) {
        res.status(404).json({ success: false, message: "الطلب غير موجود" });
        return false;
    }
    const stored = Buffer.from(String(result.rows[0].tracking_token_hash || ""), "hex");
    const supplied = Buffer.from(hashSessionToken(trackingToken), "hex");
    if (stored.length !== 32 || supplied.length !== 32 || !crypto.timingSafeEqual(stored, supplied)) {
        res.status(403).json({ success: false, message: "لا تملك صلاحية هذا الطلب" });
        return false;
    }
    return true;
}

// تسجيل رمز إشعارات الزبون باستعمال رمز تتبع الرحلة نفسه.
app.post("/api/rides/:id/push-token", async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: "رقم الرحلة غير صحيح" });
        if (!await verifyRideTrackingToken(req, res)) return;
        const token = req.body && req.body.token;
        if (typeof token !== "string" || token.length < 80 || token.length > 4096) {
            return res.status(400).json({ success: false, message: "رمز الإشعارات غير صالح" });
        }
        await pool.query(
            `INSERT INTO customer_push_tokens (token, ride_id)
             VALUES ($1, $2)
             ON CONFLICT (token) DO UPDATE
             SET ride_id = EXCLUDED.ride_id, updated_at = NOW()`,
            [token, String(req.params.id)]
        );
        return res.json({ success: true });
    } catch (error) {
        return sendError(res, error);
    }
});

app.post("/api/rides/:id/customer-accept", async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: "رقم الطلب غير صحيح" });
        if (!await verifyRideTrackingToken(req, res)) return;
        const result = await pool.query(
            `UPDATE rides SET status = 'accepted'
             WHERE id = $1 AND status = 'offered' AND price > 0
             RETURNING *`,
            [req.params.id]
        );
        if (!result.rowCount) return res.status(409).json({ success: false, message: "العرض لم يعد متاحاً أو تم الرد عليه" });
        await pool.query(
            `UPDATE ride_dispatch SET finished=TRUE,current_driver_id=NULL,
             attempt_expires_at=NULL,updated_at=NOW()
             WHERE ride_id=$1 AND enabled=TRUE`,
            [req.params.id]
        );
        await pool.query(
            `UPDATE ride_dispatch_attempts SET status='accepted',responded_at=NOW()
             WHERE ride_id=$1 AND status='offered'`,
            [req.params.id]
        );
        await sendDriverPush(
            result.rows[0].driver_id,
            "الزبون وافق على عرضك",
            "تم قبول السعر. يمكنك متابعة الرحلة.",
            { event: "ride_accepted", rideId: req.params.id }
        );
        return res.json({ success: true, ride: formatRide(result.rows[0]) });
    } catch (error) {
        return sendError(res, error);
    }
});

app.post("/api/rides/:id/customer-reject", async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({success:false,message:"رقم الطلب غير صحيح"});
        if (!await verifyRideTrackingToken(req,res)) return;
        const radarCheck=await pool.query("SELECT enabled,finished FROM ride_dispatch WHERE ride_id=$1",[req.params.id]);
        if(radarCheck.rowCount && radarCheck.rows[0].enabled && !radarCheck.rows[0].finished){
            const client=await pool.connect();
            let rejectedDriverId=null;
            try{
                await client.query("BEGIN");
                const locked=await client.query("SELECT status,driver_id FROM rides WHERE id=$1 FOR UPDATE",[req.params.id]);
                if(!locked.rowCount || locked.rows[0].status!=="offered"){
                    await client.query("ROLLBACK");
                    return res.status(409).json({success:false,message:"لا يوجد عرض سعر قابل للرفض"});
                }
                rejectedDriverId=locked.rows[0].driver_id==null?null:String(locked.rows[0].driver_id);
                await client.query("UPDATE rides SET status='pending',driver_id=NULL,price=0 WHERE id=$1 AND status='offered'",[req.params.id]);
                if(rejectedDriverId) await client.query(
                    `UPDATE ride_dispatch_attempts SET status='rejected',responded_at=NOW()
                     WHERE ride_id=$1 AND driver_id=$2 AND status='offered'`,
                    [req.params.id,rejectedDriverId]
                );
                await client.query(
                    `UPDATE ride_dispatch SET current_driver_id=NULL,attempt_expires_at=NULL,
                     next_search_at=NOW(),updated_at=NOW()
                     WHERE ride_id=$1 AND enabled=TRUE AND finished=FALSE`,
                    [req.params.id]
                );
                await client.query("COMMIT");
            }catch(error){try{await client.query("ROLLBACK");}catch(_){}throw error;}
            finally{client.release();}
            if(rejectedDriverId) await sendDriverPush(rejectedDriverId,"الزبون رفض عرض السعر","رفض الزبون السعر المقترح. شكراً لك.",{event:"ride_rejected",rideId:req.params.id});
            return res.json({success:true,message:"تم رفض العرض. الرادار يبحث عن السائق التالي."});
        }
        const result=await pool.query(
            `UPDATE rides SET status='rejected' WHERE id=$1 AND status='offered'
             RETURNING id,status,driver_id`,
            [req.params.id]
        );
        if(!result.rowCount) return res.status(409).json({success:false,message:"لا يوجد عرض سعر قابل للرفض"});
        await sendDriverPush(result.rows[0].driver_id,"الزبون رفض عرض السعر","رفض الزبون السعر المقترح. يمكنك استقبال طلبات أخرى.",{event:"ride_rejected",rideId:req.params.id});
        return res.json({success:true,message:"تم رفض عرض السعر"});
    }catch(error){return sendError(res,error);}
});

// إلغاء طلب الزبون برمز تتبع آمن، قبل بدء تنفيذ الرحلة فقط.
app.post("/api/rides/:id/customer-cancel", async (req, res) => {
    try {
        if (!validId(req.params.id)) {
            return res.status(400).json({ success: false, message: "رقم الطلب غير صحيح" });
        }
        if (!await verifyRideTrackingToken(req, res)) return;
        const result = await pool.query(
            `UPDATE rides
             SET status = 'cancelled'
             WHERE id = $1
               AND status IN ('pending', 'offered', 'accepted')
             RETURNING id, status, driver_id, pickup_location`,
            [req.params.id]
        );
        if (!result.rowCount) {
            return res.status(409).json({
                success: false,
                message: "لا يمكن إلغاء الرحلة بعد بدء تنفيذها أو بعد انتهائها."
            });
        }

        const cancelledRide = result.rows[0];
        await pool.query(
            `UPDATE ride_dispatch SET finished=TRUE,current_driver_id=NULL,
             attempt_expires_at=NULL,updated_at=NOW() WHERE ride_id=$1 AND enabled=TRUE`,
            [req.params.id]
        );
        await pool.query(
            `UPDATE ride_dispatch_attempts SET status='cancelled',responded_at=NOW()
             WHERE ride_id=$1 AND status IN ('sent','offered')`,
            [req.params.id]
        );
        const cancellationData = { event: "ride_cancelled", rideId: req.params.id };
        const radarCancelCheck = await pool.query(
            "SELECT enabled FROM ride_dispatch WHERE ride_id = $1",
            [req.params.id]
        );
        if (cancelledRide.driver_id != null) {
            await sendDriverPush(
                cancelledRide.driver_id,
                "تم إلغاء طلب الرحلة",
                "ألغى الزبون طلب هذه الرحلة.",
                cancellationData
            );
        } else if (!(radarCancelCheck.rowCount && radarCancelCheck.rows[0].enabled)) {
            await sendNearbyDriversPushForRide(
                cancelledRide,
                "تم إلغاء طلب الرحلة",
                "ألغى الزبون طلب الرحلة الذي كان قريباً منك.",
                cancellationData
            );
        }

        return res.json({
            success: true,
            message: "تم إلغاء الطلب بنجاح",
            ride: { id: Number(cancelledRide.id), status: cancelledRide.status }
        });
    } catch (error) {
        return sendError(res, error);
    }
});

// تقييم السائق من الزبون بعد اكتمال الرحلة، مع منع التقييم المكرر.
app.post("/api/rides/:id/rating", async (req, res) => {
    try {
        if (!validId(req.params.id)) {
            return res.status(400).json({ success: false, message: "رقم الرحلة غير صحيح" });
        }
        if (!await verifyRideTrackingToken(req, res)) return;

        const rating = Number(req.body && req.body.rating);
        const comment = String((req.body && req.body.comment) || "").trim();
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, message: "اختر تقييماً من نجمة إلى خمس نجوم" });
        }
        if (comment.length > 500) {
            return res.status(400).json({ success: false, message: "التعليق طويل جداً. الحد الأقصى 500 حرف." });
        }

        const rideCheck = await pool.query(
            `SELECT status, driver_id,
                    EXISTS(SELECT 1 FROM driver_ratings WHERE ride_id = rides.id) AS already_rated
             FROM rides
             WHERE id = $1`,
            [req.params.id]
        );
        if (!rideCheck.rowCount) {
            return res.status(404).json({ success: false, message: "الرحلة غير موجودة" });
        }
        const ride = rideCheck.rows[0];
        if (ride.status !== "completed" || ride.driver_id == null) {
            return res.status(409).json({ success: false, message: "يمكن تقييم السائق بعد اكتمال الرحلة فقط" });
        }
        if (ride.already_rated) {
            return res.status(409).json({ success: false, message: "سبق لك تقييم هذه الرحلة، شكراً لك" });
        }

        const saved = await pool.query(
            `INSERT INTO driver_ratings (ride_id, driver_id, rating, comment)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (ride_id) DO NOTHING
             RETURNING id, rating, comment`,
            [req.params.id, String(ride.driver_id), rating, comment || null]
        );
        if (!saved.rowCount) {
            return res.status(409).json({ success: false, message: "تم تسجيل تقييم هذه الرحلة من قبل" });
        }

        return res.json({
            success: true,
            message: "شكراً لك! تم تسجيل تقييمك بنجاح.",
            rating: saved.rows[0].rating
        });
    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END CUSTOMER PRICE DECISION =================

// ================= END ACCEPT RIDE =================

// ================= START RIDE =================

app.post("/api/rides/:id/start", async (req, res) => {
    try {

        const rideId = req.params.id;

        if (!validId(rideId)) {
            return res.status(400).json({
                success: false,
                message: "رقم الرحلة غير صحيح"
            });
        }

        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول من جديد"
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة"
            });
        }

        const driverId = String(driver.id);

        const result = await pool.query(
            `UPDATE rides
             SET status = 'started'
             WHERE id = $1
               AND driver_id = $2
               AND status = 'accepted'
             RETURNING *`,
            [rideId, driverId]
        );

        if (!result.rowCount) {
            return res.status(409).json({
                success: false,
                message: "لا يمكن بدء الرحلة. تحقق من حالة الرحلة والسائق."
            });
        }

        await sendCustomerPush(
            rideId,
            "السائق بدأ الرحلة",
            "رحلتك مع أوطو بدأت الآن.",
            { event: "ride_started", rideId }
        );
        return res.json({
            success: true,
            ride: formatRide(result.rows[0])
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= COMPLETE RIDE =================

app.post("/api/rides/:id/complete", async (req, res) => {
    try {

        const rideId = req.params.id;

        if (!validId(rideId)) {
            return res.status(400).json({
                success: false,
                message: "رقم الرحلة غير صحيح"
            });
        }

        const authHeader = req.get("authorization") || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "يرجى تسجيل الدخول من جديد"
            });
        }

        const token = authHeader.slice(7);
        const driver = await getDriverFromSession(token);

        if (!driver) {
            return res.status(401).json({
                success: false,
                message: "جلسة الدخول غير صالحة"
            });
        }

        const driverId = String(driver.id);

        const result = await pool.query(
            `UPDATE rides
             SET status = 'completed'
             WHERE id = $1
               AND driver_id = $2
               AND status = 'started'
             RETURNING *`,
            [rideId, driverId]
        );

        if (!result.rowCount) {
            return res.status(409).json({
                success: false,
                message: "لا يمكن إنهاء الرحلة. تحقق من حالتها."
            });
        }

        await sendCustomerPush(
            rideId,
            "اكتملت رحلتك",
            "شكراً لاختيارك أوطو. نتمنى لك وصولاً آمناً.",
            { event: "ride_completed", rideId }
        );
        return res.json({
            success: true,
            ride: formatRide(result.rows[0])
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END COMPLETE RIDE =================

// ================= PUBLIC RIDE STATUS =================

// حالة الرحلة وموقع السائق المرتبط بها فقط
app.get("/api/rides/:id", async (req, res) => {
    try {

        if (!validId(req.params.id)) {
            return res.status(400).json({
                success: false,
                message: "رقم الرحلة غير صحيح"
            });
        }

        const authHeader = req.get("authorization") || "";
        const trackingToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
        if (!/^[a-f0-9]{64}$/i.test(trackingToken)) {
            return res.status(401).json({
                success: false,
                message: "رابط التتبع غير صالح. استخدم الجهاز الذي أرسلت منه الطلب."
            });
        }

        const result = await pool.query(
            `SELECT
                r.id,
                r.status,
                r.price,
                r.pickup,
                r.destination,
                r.pickup_location,
                r.destination_coords,
                r.tracking_token_hash,
                rd.enabled AS radar_enabled,
                rd.radius_km AS radar_radius_km,
                rd.attempt_no AS radar_attempt_no,
                rd.current_driver_id AS radar_current_driver_id,
                rd.attempt_expires_at AS radar_attempt_expires_at,
                rd.finished AS radar_finished,
                d.name AS driver_name,
                d.phone AS driver_phone,
                d.car AS driver_car,
                d.color AS driver_color,
                d.latitude,
                d.longitude,
                d.location_updated_at
             FROM rides r
             LEFT JOIN drivers d
                ON d.id = r.driver_id
             LEFT JOIN ride_dispatch rd
                ON rd.ride_id = r.id
             WHERE r.id = $1`,
            [req.params.id]
        );

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "الرحلة غير موجودة"
            });
        }

        const ride = result.rows[0];
        const storedTokenHash = String(ride.tracking_token_hash || "");
        const suppliedTokenHash = hashSessionToken(trackingToken);
        const storedHashBuffer = Buffer.from(storedTokenHash, "hex");
        const suppliedHashBuffer = Buffer.from(suppliedTokenHash, "hex");
        if (
            storedHashBuffer.length !== suppliedHashBuffer.length ||
            storedHashBuffer.length !== 32 ||
            !crypto.timingSafeEqual(storedHashBuffer, suppliedHashBuffer)
        ) {
            return res.status(403).json({
                success: false,
                message: "لا تملك صلاحية متابعة هذه الرحلة."
            });
        }

        if (ride.radar_enabled) {
            await advanceRideRadar(req.params.id);
            const refreshed = await pool.query(
                `SELECT r.id,r.status,r.price,r.pickup,r.destination,r.pickup_location,
                        r.destination_coords,r.tracking_token_hash,
                        rd.enabled AS radar_enabled,rd.radius_km AS radar_radius_km,
                        rd.attempt_no AS radar_attempt_no,rd.current_driver_id AS radar_current_driver_id,
                        rd.attempt_expires_at AS radar_attempt_expires_at,rd.finished AS radar_finished,
                        d.name AS driver_name,d.phone AS driver_phone,d.car AS driver_car,
                        d.color AS driver_color,d.latitude,d.longitude,d.location_updated_at
                 FROM rides r LEFT JOIN drivers d ON d.id=r.driver_id
                 LEFT JOIN ride_dispatch rd ON rd.ride_id=r.id WHERE r.id=$1`,
                [req.params.id]
            );
            if(refreshed.rowCount) Object.assign(ride,refreshed.rows[0]);
        }

        let driverLocation = null;

        // نعرض الموقع فقط أثناء توجه السائق للزبون
        // أو أثناء تنفيذ الرحلة
        if (
            ["accepted", "started"].includes(ride.status) &&
            ride.latitude !== null &&
            ride.longitude !== null &&
            ride.location_updated_at &&
            Date.now() - new Date(ride.location_updated_at).getTime() <= 60000
        ) {

            driverLocation = {
                latitude: Number(ride.latitude),
                longitude: Number(ride.longitude),
                updatedAt: ride.location_updated_at
            };

        }

        return res.json({
            success: true,
            ride: {
                id: Number(ride.id),
                status: ride.status,
                price: Number(ride.price) || 0,
                pickup: ride.pickup || "",
                destination: ride.destination || "",
                pickupLocation: ride.pickup_location || null,
                destinationCoords: ride.destination_coords || null,
                radar: ride.radar_enabled ? {
                    enabled:true,
                    radiusKm:Number(ride.radar_radius_km)||2,
                    attemptNumber:Number(ride.radar_attempt_no)||0,
                    waitingForDriver:ride.radar_current_driver_id!=null && !!ride.radar_attempt_expires_at,
                    finished:!!ride.radar_finished
                } : null,
                driver: ride.driver_name ? {
                    name: ride.driver_name,
                    phone: ride.driver_phone || "",
                    car: ride.driver_car || "",
                    color: ride.driver_color || ""
                } : null,
                driverLocation
            }
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END PUBLIC RIDE STATUS =================

// ================= ADMIN LOGIN =================

app.post("/api/admin/login", adminLoginLimiter, (req, res) => {
    const adminKey = process.env.ADMIN_KEY;

    if (!adminKey) {
        return res.status(503).json({
            success: false,
            message: "إعداد دخول الإدارة غير مكتمل في الخادم"
        });
    }

    const suppliedKey = String(req.body.key || "");

    if (!safeStringEqual(suppliedKey, adminKey)) {
        return res.status(401).json({
            success: false,
            message: "رمز الإدارة غير صحيح"
        });
    }

    res.json({ success: true });
});

// تسجيل جهاز الإدارة لاستقبال تنبيهات تسجيل السائقين الجدد.
app.post("/api/admin/push-token", async (req, res) => {
    try {
        if (!requireAdminKey(req, res)) return;
        const token = req.body && req.body.token;
        if (typeof token !== "string" || token.length < 80 || token.length > 4096) {
            return res.status(400).json({ success: false, message: "رمز الإشعارات غير صالح" });
        }
        await pool.query(
            `INSERT INTO admin_push_tokens (token)
             VALUES ($1)
             ON CONFLICT (token) DO UPDATE SET updated_at = NOW()`,
            [token]
        );
        return res.json({ success: true });
    } catch (error) {
        return sendError(res, error);
    }
});

app.delete("/api/admin/push-token", async (req, res) => {
    try {
        if (!requireAdminKey(req, res)) return;
        const token = req.body && req.body.token;
        if (typeof token !== "string" || token.length < 80 || token.length > 4096) {
            return res.status(400).json({ success: false, message: "رمز الإشعارات غير صالح" });
        }
        await pool.query("DELETE FROM admin_push_tokens WHERE token = $1", [token]);
        return res.json({ success: true });
    } catch (error) {
        return sendError(res, error);
    }
});


// ================= ADMIN SUBSCRIPTION HISTORY =================

app.get("/api/admin/drivers/:id/subscription-history", async (req, res) => {
    try {
        const adminKey = process.env.ADMIN_KEY;

        if (!adminKey) {
            return res.status(503).json({
                success: false,
                message: "إعداد دخول الإدارة غير مكتمل"
            });
        }

        if (!safeStringEqual(req.get("x-admin-key") || "", adminKey)) {
            return res.status(401).json({
                success: false,
                message: "يجب تسجيل الدخول إلى الإدارة"
            });
        }

        const driverId = req.params.id;

        if (!validId(driverId)) {
            return res.status(400).json({
                success: false,
                message: "رقم السائق غير صحيح"
            });
        }

        const result = await pool.query(
            `SELECT
                id,
                action,
                subscription_started_at,
                subscription_expires_at,
                created_at
             FROM driver_subscription_history
             WHERE driver_id = $1
             ORDER BY created_at DESC, id DESC`,
            [driverId]
        );

        return res.json({
            success: true,
            history: result.rows
        });

    } catch (error) {
        return sendError(res, error);
    }
});

// ================= END ADMIN SUBSCRIPTION HISTORY =================

// ================= ADMIN DRIVER SUBSCRIPTION =================


app.post("/api/admin/drivers/:id/subscription", async (req, res) => {
    let client;

    try {
        const adminKey = process.env.ADMIN_KEY;

        if (!adminKey) {
            return res.status(503).json({
                success: false,
                message: "إعداد دخول الإدارة غير مكتمل"
            });
        }

        if (!safeStringEqual(req.get("x-admin-key") || "", adminKey)) {
            return res.status(401).json({
                success: false,
                message: "يجب تسجيل الدخول إلى الإدارة"
            });
        }

        const driverId = req.params.id;
        const action = req.body.action;

        if (!validId(driverId)) {
            return res.status(400).json({
                success: false,
                message: "رقم السائق غير صحيح"
            });
        }

        if (!["activate", "renew"].includes(action)) {
            return res.status(400).json({
                success: false,
                message: "عملية الاشتراك غير صحيحة"
            });
        }

        client = await pool.connect();

        await client.query("BEGIN");

        const result = await client.query(
            `UPDATE drivers
             SET
                subscription_status = 'active',

                subscription_started_at =
                    CASE
                        WHEN subscription_expires_at IS NULL
                          OR subscription_expires_at <= NOW()
                        THEN NOW()
                        ELSE subscription_started_at
                    END,

                subscription_expires_at =
                    CASE
                        WHEN subscription_expires_at > NOW()
                        THEN subscription_expires_at + INTERVAL '1 month'
                        ELSE NOW() + INTERVAL '1 month'
                    END

             WHERE id = $1
             RETURNING *`,
            [driverId]
        );

        if (!result.rowCount) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                success: false,
                message: "السائق غير موجود"
            });
        }

        const driver = result.rows[0];

        await client.query(
            `INSERT INTO driver_subscription_history (
                driver_id,
                action,
                subscription_started_at,
                subscription_expires_at
            )
            VALUES ($1, $2, $3, $4)`,
            [
                driver.id,
                action,
                driver.subscription_started_at,
                driver.subscription_expires_at
            ]
        );

        let referralRewardGranted = false;
        if (["activate", "renew"].includes(action)) {
            const referral = await client.query(
                `SELECT id,inviter_driver_id,reward_days FROM driver_referrals
                 WHERE referred_driver_id=$1 AND status='pending' FOR UPDATE`,[driverId]
            );
            if (referral.rowCount && referral.rows[0].inviter_driver_id) {
                const ref=referral.rows[0];
                const reward=await client.query(
                    `UPDATE drivers SET subscription_status='active',
                     subscription_started_at=COALESCE(subscription_started_at,NOW()),
                     subscription_expires_at=GREATEST(COALESCE(subscription_expires_at,NOW()),NOW())
                        + ($2::int * INTERVAL '1 day')
                     WHERE id=$1 RETURNING id`,
                    [String(ref.inviter_driver_id),Number(ref.reward_days)]
                );
                if(reward.rowCount){
                    await client.query(`UPDATE driver_referrals SET status='rewarded',rewarded_at=NOW()
                        WHERE id=$1 AND status='pending'`,[ref.id]);
                    referralRewardGranted=true;
                }
            }
        }

        await client.query("COMMIT");

        return res.json({
            success: true,
            referralRewardGranted,
            message: action === "activate"
                ? "تم تفعيل اشتراك السائق بنجاح"
                : "تم تجديد اشتراك السائق بنجاح",
            driver: formatDriver(driver)
        });

    } catch (error) {

        if (client) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("Subscription rollback error:", rollbackError);
            }
        }

        return sendError(res, error);

    } finally {

        if (client) {
            client.release();
        }

    }
});


// ================= END ADMIN DRIVER SUBSCRIPTION =================


// ADMIN CUSTOMER AND DRIVER DELETE
function requireAdminKey(req,res){
 const key=process.env.ADMIN_KEY;
 if(!key){res.status(503).json({success:false,message:"إعداد دخول الإدارة غير مكتمل"});return false;}
 if(!safeStringEqual(req.get("x-admin-key") || "",key)){res.status(401).json({success:false,message:"يجب تسجيل الدخول إلى الإدارة"});return false;}
 return true;
}
app.delete("/api/admin/customers",async(req,res)=>{
 try{
  if(!requireAdminKey(req,res))return;
  const rawIds=req.body&&req.body.ids;
  if(!Array.isArray(rawIds)||rawIds.length===0||rawIds.length>500||rawIds.some(id=>!validId(String(id)))){
   return res.status(400).json({success:false,message:"قائمة الزبائن المحددين غير صحيحة"});
  }
  const ids=[...new Set(rawIds.map(id=>String(id)))];
  const result=await pool.query("DELETE FROM customers WHERE id=ANY($1::bigint[]) RETURNING id",[ids]);
  return res.json({success:true,message:"تم حذف بيانات الزبائن المحددين مع الاحتفاظ بالرحلات",deletedCount:result.rowCount});
 }catch(error){return sendError(res,error);}
});
app.delete("/api/admin/customers/:id",async(req,res)=>{
 try{if(!requireAdminKey(req,res))return;const id=req.params.id;if(!validId(id))return res.status(400).json({success:false,message:"رقم الزبون غير صحيح"});const r=await pool.query("DELETE FROM customers WHERE id=$1 RETURNING id",[id]);if(!r.rowCount)return res.status(404).json({success:false,message:"سجل الزبون غير موجود"});return res.json({success:true,message:"تم حذف السجل مع الاحتفاظ بالرحلات"});}catch(e){return sendError(res,e);}
});
app.delete("/api/admin/drivers/:id",async(req,res)=>{
 let client;
 try{
  if(!requireAdminKey(req,res))return;const id=req.params.id;if(!validId(id))return res.status(400).json({success:false,message:"رقم السائق غير صحيح"});
  client=await pool.connect();await client.query("BEGIN");
  const found=await client.query("SELECT id FROM drivers WHERE id=$1 FOR UPDATE",[id]);
  if(!found.rowCount){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"حساب السائق غير موجود"});}
  // حماية الرحلات الحية: لا نحذف حساب سائق مرتبط برحلة مقبولة أو قيد التنفيذ.
  const activeRides=await client.query(
   "SELECT id FROM rides WHERE driver_id=$1 AND status IN ('accepted','started') FOR UPDATE",
   [id]
  );
  if(activeRides.rowCount){
   await client.query("ROLLBACK");
   return res.status(409).json({
    success:false,
    message:"لا يمكن حذف حساب السائق حالياً؛ لديه رحلة مقبولة أو قيد التنفيذ. أنهِ الرحلة أولاً ثم أعد المحاولة."
   });
  }
  await client.query("DELETE FROM driver_sessions WHERE driver_id=$1",[id]);
  await client.query("UPDATE rides SET driver_id=NULL WHERE driver_id=$1",[id]);
  await client.query("DELETE FROM driver_subscription_history WHERE driver_id=$1",[id]);
  await client.query("DELETE FROM drivers WHERE id=$1",[id]);await client.query("COMMIT");
  return res.json({success:true,message:"تم حذف الحساب مع الاحتفاظ بالرحلات السابقة"});
 }catch(e){if(client){try{await client.query("ROLLBACK");}catch(rollback){console.error(rollback);}}return sendError(res,e);}
 finally{if(client)client.release();}
});
app.delete("/api/admin/rides/:id",async(req,res)=>{
  try{
    if(!requireAdminKey(req,res))return;
    const id=req.params.id;
    if(!validId(id))return res.status(400).json({success:false,message:"رقم الرحلة غير صحيح"});
    const result=await pool.query("DELETE FROM rides WHERE id=$1 RETURNING id",[id]);
    if(!result.rowCount)return res.status(404).json({success:false,message:"الرحلة غير موجودة"});
    return res.json({success:true,message:"تم حذف الرحلة",deletedCount:result.rowCount});
  }catch(error){return sendError(res,error);}
});

app.delete("/api/admin/rides",async(req,res)=>{
  try{
    if(!requireAdminKey(req,res))return;
    const rawIds=req.body&&req.body.ids;
    if(!Array.isArray(rawIds)||rawIds.length===0||rawIds.length>500||rawIds.some(id=>!validId(String(id)))){
      return res.status(400).json({success:false,message:"قائمة الرحلات المحددة غير صحيحة"});
    }
    const ids=[...new Set(rawIds.map(id=>String(id)))];
    const result=await pool.query("DELETE FROM rides WHERE id=ANY($1::bigint[]) RETURNING id",[ids]);
    return res.json({success:true,message:"تم حذف الرحلات المحددة",deletedCount:result.rowCount});
  }catch(error){return sendError(res,error);}
});

// END ADMIN CUSTOMER AND DRIVER DELETE

// ================= ADMIN DATA =================

app.get("/api/admin", async (req, res) => {
    try {
        res.set("Cache-Control", "no-store");
        const adminKey = process.env.ADMIN_KEY;

        if (!adminKey) {
            return res.status(503).json({
                success: false,
                message: "إعداد دخول الإدارة غير مكتمل"
            });
        }

        if (!safeStringEqual(req.get("x-admin-key") || "", adminKey)) {
            return res.status(401).json({
                success: false,
                message: "يجب تسجيل الدخول إلى الإدارة"
            });
        }

        const [
            customersCount,
            driversCount,
            ridesCount,
            pendingCount,
            completedCount,
            drivers,
            customers,
            rides
        ] = await Promise.all([
            pool.query("SELECT COUNT(*) FROM customers"),
            pool.query("SELECT COUNT(*) FROM drivers"),
            pool.query("SELECT COUNT(*) FROM rides"),
            pool.query("SELECT COUNT(*) FROM rides WHERE status = 'pending'"),
            pool.query("SELECT COUNT(*) FROM rides WHERE status = 'completed'"),
            pool.query(`
                SELECT
                    d.*,
                    (SELECT ROUND(AVG(dr.rating)::numeric, 1)
                     FROM driver_ratings dr WHERE dr.driver_id = d.id) AS rating,
                    (SELECT COUNT(*)::int
                     FROM driver_ratings dr WHERE dr.driver_id = d.id) AS rating_count,
                    COALESCE(rs.total, 0)::int AS rides_total,
                    COALESCE(rs.completed, 0)::int AS rides_completed,
                    COALESCE(rs.rejected, 0)::int AS rides_rejected,
                    COALESCE(rs.cancelled, 0)::int AS rides_cancelled
                FROM drivers d
                LEFT JOIN (
                    SELECT
                        driver_id,
                        COUNT(*) AS total,
                        COUNT(*) FILTER (WHERE status = 'completed') AS completed,
                        COUNT(*) FILTER (WHERE status = 'rejected') AS rejected,
                        COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled
                    FROM rides
                    WHERE driver_id IS NOT NULL
                    GROUP BY driver_id
                ) rs ON rs.driver_id = d.id
                ORDER BY d.created_at DESC
            `),
            pool.query("SELECT * FROM customers ORDER BY created_at DESC"),
            pool.query("SELECT * FROM rides ORDER BY created_at DESC")
        ]);

        res.json({
            success: true,
            statistics: {
                customers: Number(customersCount.rows[0].count),
                drivers: Number(driversCount.rows[0].count),
                rides: Number(ridesCount.rows[0].count),
                pending: Number(pendingCount.rows[0].count),
                completed: Number(completedCount.rows[0].count)
            },
            drivers: drivers.rows.map(formatDriver),
            customers: customers.rows.map(row => ({
                id: Number(row.id),
                name: row.name,
                phone: row.phone,
                createdAt: row.created_at
            })),
            rides: rides.rows.map(formatRide)
        });
    } catch (error) {
        return sendError(res, error);
    }
});


// ================= AUTO EXPIRE DRIVER SUBSCRIPTIONS =================

async function expireExpiredDriverSubscriptions() {
    try {
        const result = await pool.query(`
            UPDATE drivers AS d
            SET online = FALSE,
                latitude = NULL,
                longitude = NULL,
                location_updated_at = NULL
            WHERE d.online = TRUE
              AND d.subscription_status = 'active'
              AND d.subscription_expires_at IS NOT NULL
              AND d.subscription_expires_at <= NOW()
              AND NOT EXISTS (
                  SELECT 1
                  FROM rides AS r
                  WHERE r.driver_id = d.id
                    AND r.status IN ('accepted', 'started')
              )
            RETURNING d.id
        `);

        if (result.rowCount > 0) {
            console.log(
                `Auto-offline: ${result.rowCount} expired driver(s)`
            );
        }
    } catch (error) {
        console.error(
            "Subscription expiry check failed:",
            error
        );
    }
}

async function sendUpcomingSubscriptionReminders() {
    try {
        if (!firebaseMessaging) return;
        const candidates = await pool.query(`
            SELECT d.id, d.name, d.subscription_expires_at
            FROM drivers d
            WHERE d.subscription_status = 'active'
              AND d.subscription_expires_at > NOW()
              AND d.subscription_expires_at <= NOW() + INTERVAL '48 hours'
              AND EXISTS (
                  SELECT 1 FROM driver_push_tokens p WHERE p.driver_id = d.id
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM driver_subscription_notifications n
                  WHERE n.driver_id = d.id
                    AND n.subscription_expires_at = d.subscription_expires_at
                    AND n.notification_type = 'two_days_before'
              )
            ORDER BY d.subscription_expires_at ASC
            LIMIT 200
        `);

        for (const driver of candidates.rows) {
            const reserved = await pool.query(`
                INSERT INTO driver_subscription_notifications
                    (driver_id, subscription_expires_at, notification_type)
                VALUES ($1, $2, 'two_days_before')
                ON CONFLICT DO NOTHING
                RETURNING driver_id
            `, [String(driver.id), driver.subscription_expires_at]);
            if (!reserved.rowCount) continue;

            const expiryDate = new Date(driver.subscription_expires_at);
            const dateText = expiryDate.toLocaleDateString("ar-DZ", { timeZone: "Africa/Algiers" });
            const sentCount = await sendDriverPush(
                driver.id,
                "⏳ اشتراك أوطو يقترب من الانتهاء",
                "باقي يومان على نهاية اشتراكك (" + dateText + "). جدّد اشتراكك لتواصل استقبال الرحلات.",
                {
                    event: "subscription_expiry_reminder",
                    driverId: String(driver.id),
                    expiresAt: expiryDate.toISOString()
                }
            );

            // إذا لم يصل الإرسال لأي جهاز، ارفع الحجز حتى يعاد المحاولة في الفحص القادم.
            if (!sentCount) {
                await pool.query(`
                    DELETE FROM driver_subscription_notifications
                    WHERE driver_id = $1
                      AND subscription_expires_at = $2
                      AND notification_type = 'two_days_before'
                `, [String(driver.id), driver.subscription_expires_at]);
            }
        }
    } catch (error) {
        console.error("Upcoming subscription reminder check failed:", error);
    }
}

// ================= END AUTO EXPIRE DRIVER SUBSCRIPTIONS =================


// ================= START SERVER =================

async function startServer() {
    try {
        await initializeDatabase();

await expireExpiredDriverSubscriptions();
await sendUpcomingSubscriptionReminders();

// Advance radar timeouts even when the customer's app is in the background.
await processPendingRideRadars();
setInterval(() => {
    processPendingRideRadars();
}, 3000);

setInterval(() => {
    expireExpiredDriverSubscriptions();
}, 60 * 1000);

setInterval(() => {
    sendUpcomingSubscriptionReminders();
}, 15 * 60 * 1000);

app.listen(PORT, () => {
            console.log(`Tawsila running on port ${PORT}`);
            console.log("PostgreSQL connection successful!");
        });
    } catch (error) {
        console.error("Database initialization failed:", error);
        process.exit(1);
    }
}

startServer();
