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
| `TOKEN_DAYS` | `30` |
| `APP_NAME` | `FB Helper Admin` (optional) |
| `APP_SUBTITLE` | `Generate 30-day API tokens for extension users` (optional) |

→ **Create Web Service**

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
4. **Generate token** → `fbh_...` কপি → ইউজারকে দিন  

Terminal দরকার নেই।

## ধাপ ৬ — ইউজার এক্সটেনশন Connect

1. Extension **Reload**
2. Popup-এ:
   - **License server URL** = `https://YOUR-APP.onrender.com`
   - **API token** = অ্যাডমিনের দেওয়া `fbh_...`
3. **Connect**

## Free tier নোট

- প্রথম রিকোয়েস্টে ৩০–৬০ সেকেন্ড delay হতে পারে (sleep থেকে জাগে)
- Free tier-এ রিস্টার্ট হলে `tokens.json` মুছে যেতে পারে — গুরুত্বপূর্ণ প্রোডাকশনে **paid plan + disk** বা DB ব্যবহার করুন
- Admin secret কখনো GitHub-এ কমিট করবেন না

## দ্রুত চেক

```
https://YOUR-APP.onrender.com/api/health
```

`{"ok":true,...}` দেখলে সার্ভার ঠিক আছে।
