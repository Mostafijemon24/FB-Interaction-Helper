# Cloud Deploy (Render) — Admin Panel ২৪/৭

Deploy করলে Terminal লাগবে না। Admin শুধু ব্রাউজারে গিয়ে **Generate token** চাপবে।

## ধাপ ১ — GitHub-এ কোড থাকুক

রিপো: https://github.com/Mostafijemon24/FB-Interaction-Helper  

(এখনো push না থাকলে স্থানীয় থেকে push করুন।)

## ধাপ ২ — Render-এ সাইন আপ

1. [https://render.com](https://render.com) → Sign up (GitHub দিয়ে)
2. Dashboard → **New +** → **Web Service**
3. আপনার `FB-Interaction-Helper` রিপো সিলেক্ট করুন

## ধাপ ৩ — সেটিংস

| Field | Value |
|-------|--------|
| Name | `fb-helper-license` |
| Root Directory | `server` |
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Instance Type | **Free** |

## ধাপ ৪ — Environment Variables

**Environment** ট্যাবে যোগ করুন:

| Key | Value |
|-----|--------|
| `ADMIN_SECRET` | নিজের শক্ত পাসওয়ার্ড (যেমন `MyAdminKey2026!`) |
| `TOKEN_SECRET` | আলাদা স্থায়ী সিক্রেট (একবার সেট করে আর বদলাবেন না) |
| `TOKEN_DAYS` | `30` |
| `TOKEN_MAX_DEVICES` | `1` (একটা টোকেন কত ডিভাইসে চলবে — ডিফল্ট) |
| `APP_NAME` | `FB Helper Admin` (optional) |
| `APP_SUBTITLE` | `Generate 30-day API tokens for extension users` (optional) |
| `UPSTASH_REDIS_REST_URL` | Upstash Redis REST URL (নিচে ধাপ ৪ব) |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash Redis REST token |

`TOKEN_SECRET` একবার সেট করুন এবং স্থায়ী রাখুন। `ADMIN_SECRET` বদলালেও টোকেন সিগনেচার ভাঙবে না।

→ **Create Web Service**

## ধাপ ৪ব — Upstash Redis (টোকেন ৩০ দিন সেভ রাখতে — জরুরি)

Render **Free** ডিস্ক মুছে যায় (restart/sleep)। তাই টোকেন লিস্ট Upstash-এ রাখুন (ফ্রি):

1. [https://console.upstash.com](https://console.upstash.com) → Sign up  
2. **Create Database** → Redis → region কাছাকাছি → Create  
3. **REST API** ট্যাব থেকে কপি করুন:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
4. Render → আপনার service → **Environment** → দুটো key পেস্ট → **Save Changes** → Manual Deploy  

চেক: `https://YOUR-APP.onrender.com/api/health`  
`"storage":{"backend":"upstash-redis","durable":true}` দেখলে ঠিক আছে।

এখন Generate করা টোকেন revoke না করা পর্যন্ত (বা expiry পর্যন্ত) অ্যাডমিন লিস্টে থাকবে — ব্রাউজার ক্লিয়ার বা Render restart-এও হারাবে না।

## Admin bookmark (one-time)

Admin শুধু এই private link bookmark করবে (secret URL-এ একবার):

```
https://YOUR-APP.onrender.com/admin/?key=YOUR_ADMIN_SECRET
```

প্রথম visit-এ login হবে, তারপর URL থেকে key সরে যাবে।  
Secret শুধু Render Environment-এ সেট — Admin panel-এ আর লিখতে হবে না।

২–৩ মিনিট পর Status = **Live** হবে। URL পাবেন যেমন:

```
https://fb-helper-license.onrender.com
```

## ধাপ ৫ — Admin Panel (প্রতিবার এখানেই)

1. ব্রাউজারে খুলুন:  
   `https://YOUR-APP.onrender.com/admin/`
2. **API base URL** = আপনার Render URL  
3. **Admin secret** = Render-এ সেট করা `ADMIN_SECRET`  
4. **Days** (কত দিন চলবে) + **Users** (কত ডিভাইসে চলবে) সেট করুন  
5. **Generate token** → `fbh_...` কপি → ইউজারকে দিন  

Terminal দরকার নেই।

### টোকেন শেয়ার আটকানো

টেবিলে প্রতিটি টোকেনের পাশে `used/max` দেখাবে — অর্থাৎ কত ডিভাইস ব্যবহার করছে।

- সংখ্যার ঘরটি বদলে যেকোনো সময় লিমিট বাড়ানো/কমানো যায়
- **Free** চাপলে বাঁধা ডিভাইস ছেড়ে দেয় (ইউজার নতুন পিসি/রিইনস্টলে আবার Connect করতে পারবে)
- লিমিট পূর্ণ হলে নতুন কেউ ওই টোকেন দিয়ে Connect করতে পারবে না

## ধাপ ৬ — ইউজার এক্সটেনশন Connect

1. Extension **Reload**
2. Popup-এ:
   - **License server URL** = `https://YOUR-APP.onrender.com`
   - **API token** = অ্যাডমিনের দেওয়া `fbh_...`
3. **Connect**

## Free tier নোট

- প্রথম রিকোয়েস্টে ৩০–৬০ সেকেন্ড delay হতে পারে (sleep থেকে জাগে)
- **`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` সেট করুন** — না হলে Render restart-এ পুরনো ফাইল-ভিত্তিক লিস্ট মুছে যেতে পারে
- Signed token + browser backup আছে, কিন্তু ক্লাউডে স্থায়ী স্টোরেজ = Upstash (ফ্রি)
- Admin secret কখনো GitHub-এ কমিট করবেন না
- Admin login: `/admin/?key=YOUR_ADMIN_SECRET` একবার খুলে bookmark রাখুন (কুকি ~৩০ দিন)

## দ্রুত চেক

```
https://YOUR-APP.onrender.com/api/health
```

`{"ok":true,...}` দেখলে সার্ভার ঠিক আছে।
