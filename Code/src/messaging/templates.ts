// Registry of Meta message templates: needed for real phones outside the 24-hour window.
// This file is the source for the template submission to Meta (name, category, wording per language).
// {{1}}, {{2}} ... are Meta's placeholders; the same wording fills the free fallback message.
import type { Lang } from '../i18n.js';
import type { Button, Outbound } from './types.js';

interface TemplateDef {
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  purpose: string;
  body: Record<Lang, string>;
  buttons?: Record<Lang, string[]>; // quick replies, in order
}

export const TEMPLATES = {
  job_alert: {
    category: 'UTILITY',
    purpose: 'Ask a verified worker/shop nearby if they can take a request (area and distance only, no customer details)',
    // Meta: parameters must be one line (no new lines or tabs); the body itself may have line breaks.
    body: {
      en: 'New request · {{1}}\n{{2}}\nWhen: {{3}}\n📍 {{4}}\nAre you available?',
      ta: 'புதிய கோரிக்கை · {{1}}\n{{2}}\nஎப்போது: {{3}}\n📍 {{4}}\nநீங்கள் வர முடியுமா?',
    },
    buttons: { en: ['Available', 'Not now'], ta: ['வர தயார்', 'இப்போது இல்லை'] },
  },
  shop_alert: {
    category: 'UTILITY',
    purpose: 'Ask a verified shop nearby if an item is in stock (area and distance only, no customer details)',
    body: {
      en: 'Customer request · {{1}}\n{{2}}\n📍 {{3}}\nDo you have this in stock?',
      ta: 'வாடிக்கையாளர் கோரிக்கை · {{1}}\n{{2}}\n📍 {{3}}\nஇது உங்களிடம் இருக்கிறதா?',
    },
    buttons: { en: ['Available', 'Not in stock'], ta: ['இருக்கிறது', 'இல்லை'] },
  },
  shop_followup: {
    category: 'UTILITY',
    purpose: '24 hours after a shop referral, ask the customer if the shop had the item',
    body: {
      en: 'Did {{1}} have {{2}}? Your answer keeps shop replies honest.',
      ta: '{{1}}-ல் {{2}} கிடைத்ததா? உங்கள் பதில் கடைகளின் பதில்களை நேர்மையாக வைக்க உதவும்.',
    },
    buttons: { en: ['Yes, they had it', 'No, not in stock', "I didn't go"], ta: ['ஆம், கிடைத்தது', 'கிடைக்கவில்லை', 'நான் போகவில்லை'] },
  },
  stock_penalty: {
    category: 'UTILITY',
    purpose: 'Tell a shop a customer reported the item was not in stock after it tapped Available',
    body: {
      en: 'A customer said "{{1}}" was not in stock when they came. Tapping Available without the item costs points: -{{2}}. If this is wrong, reply GRIEVANCE.',
      ta: 'வாடிக்கையாளர் வந்தபோது "{{1}}" இல்லை என்று கூறினார். பொருள் இல்லாமல் "இருக்கிறது" என்று தட்டினால் புள்ளிகள் குறையும்: -{{2}}. இது தவறு என்றால் GRIEVANCE அனுப்பவும்.',
    },
  },
  listing_chosen: {
    category: 'UTILITY',
    purpose: 'Tell an owner/broker that someone chose their listing (never who: no name or number of the seeker)',
    body: {
      en: 'Someone chose your {{1}} ({{2}}) through Household Agent and has your number. They may call you to visit. For everyone\'s privacy we do not share their details.',
      ta: 'Household Agent மூலம் ஒருவர் உங்கள் {{1}} ({{2}})-ஐத் தேர்ந்தெடுத்துள்ளார், உங்கள் எண் அவரிடம் உள்ளது. பார்வையிட அவர் உங்களை அழைக்கலாம். அனைவரின் தனியுரிமைக்காக அவரது விவரங்களை நாங்கள் பகிர்வதில்லை.',
    },
    buttons: { en: ['My listings'], ta: ['என் பட்டியல்கள்'] },
  },
  broker_lead: {
    category: 'UTILITY',
    purpose: 'Send a broker a buyer/tenant lead (the seeker opted in to be contacted by up to 3 brokers)',
    body: {
      en: 'New lead · {{1}}\nArea: {{2}}\nBudget: {{3}}\nContact: {{4}} · 📞 {{5}}\nThey asked for verified brokers to contact them.',
      ta: 'புதிய தொடர்பு · {{1}}\nபகுதி: {{2}}\nபட்ஜெட்: {{3}}\nதொடர்பு: {{4}} · 📞 {{5}}\nசரிபார்க்கப்பட்ட புரோக்கர்கள் தொடர்பு கொள்ளச் சொன்னார்.',
    },
  },
  listing_expired: {
    category: 'UTILITY',
    purpose: 'Tell an owner/broker their listing ended after 60 days',
    body: {
      en: 'Your listing {{1}} has ended after 60 days. Reply RENEW {{1}} to list it again for 60 days.',
      ta: 'உங்கள் பட்டியல் {{1}} 60 நாட்களுக்குப் பிறகு முடிந்தது. மீண்டும் 60 நாட்களுக்குப் பட்டியலிட RENEW {{1}} என்று அனுப்பவும்.',
    },
  },
  service_followup: {
    category: 'UTILITY',
    purpose: '24 hours after a match, ask the customer how it went (PDF p4, gate 2)',
    body: {
      en: 'How did it go with {{1}} ({{2}})? Your answer helps keep the service trustworthy for everyone.',
      ta: '{{1}} ({{2}}) உடன் எப்படி இருந்தது? உங்கள் பதில் அனைவருக்கும் சேவையை நம்பகமானதாக வைக்க உதவும்.',
    },
    buttons: { en: ['Went well', 'Had a problem', 'Nobody came'], ta: ['நன்றாக இருந்தது', 'பிரச்சனை இருந்தது', 'யாரும் வரவில்லை'] },
  },
  lead_followup: {
    category: 'UTILITY',
    purpose: '24 hours after brokers get a lead, ask the customer how it went (found a place, still looking, a problem)',
    body: {
      en: 'Yesterday you asked verified brokers to contact you about a place {{1}} in {{2}}. How is it going?',
      ta: 'நேற்று {{2}} பகுதியில் {{1}} இடம் பற்றி சரிபார்க்கப்பட்ட புரோக்கர்கள் உங்களைத் தொடர்பு கொள்ளக் கேட்டீர்கள். எப்படிப் போகிறது?',
    },
    buttons: { en: ['Found a place', 'Still looking', 'Had a problem'], ta: ['இடம் கிடைத்தது', 'இன்னும் தேடுகிறேன்', 'பிரச்சனை இருந்தது'] },
  },
  member_warning: {
    category: 'UTILITY',
    purpose: 'Tell a member a customer reported a minor problem (warning + small point loss)',
    body: {
      en: 'A customer reported a problem with a recent job: {{1}}. This is a warning and costs {{2}} points. If this is wrong, tap Appeal and a person will review it within 48 hours.',
      ta: 'சமீபத்திய வேலை குறித்து ஒரு வாடிக்கையாளர் புகார் அளித்தார்: {{1}}. இது ஒரு எச்சரிக்கை, {{2}} புள்ளிகள் குறையும். இது தவறு என்றால் "மேல்முறையீடு" தட்டவும்; 48 மணி நேரத்திற்குள் ஒருவர் பரிசீலிப்பார்.',
    },
    buttons: { en: ['Appeal'], ta: ['மேல்முறையீடு'] },
  },
  member_strike: {
    category: 'UTILITY',
    purpose: 'Tell a member a major report gave them a strike',
    body: {
      en: 'A customer reported: {{1}}. This is a strike ({{2}} in the last 90 days). 3 strikes mean 30 days without requests. If this is wrong, tap Appeal and a person will review it within 48 hours.',
      ta: 'ஒரு வாடிக்கையாளர் புகார் அளித்தார்: {{1}}. இது ஒரு ஸ்ட்ரைக் (கடந்த 90 நாட்களில் {{2}}). 3 ஸ்ட்ரைக்குகள் என்றால் 30 நாட்கள் கோரிக்கைகள் வராது. இது தவறு என்றால் "மேல்முறையீடு" தட்டவும்; 48 மணி நேரத்திற்குள் ஒருவர் பரிசீலிப்பார்.',
    },
    buttons: { en: ['Appeal'], ta: ['மேல்முறையீடு'] },
  },
  member_suspended: {
    category: 'UTILITY',
    purpose: 'Tell a member their account is paused (3 strikes, a critical report, or by the team)',
    body: {
      en: 'Your account is paused: {{1}}. You will not get requests until {{2}}. Tap Appeal to ask a person to review it.',
      ta: 'உங்கள் கணக்கு இடைநிறுத்தப்பட்டுள்ளது: {{1}}. {{2}} வரை கோரிக்கைகள் வராது. ஒருவர் பரிசீலிக்க "மேல்முறையீடு" தட்டவும்.',
    },
    buttons: { en: ['Appeal'], ta: ['மேல்முறையீடு'] },
  },
  member_reinstated: {
    category: 'UTILITY',
    purpose: 'Tell a member their 30-day pause has ended (they return as New)',
    body: {
      en: 'Your 30-day pause has ended. You are back as a NEW · ID Verified member and will get requests again. Welcome back.',
      ta: 'உங்கள் 30 நாள் இடைநிறுத்தம் முடிந்தது. நீங்கள் மீண்டும் NEW · ID Verified உறுப்பினராக கோரிக்கைகளைப் பெறுவீர்கள். மீண்டும் வருக.',
    },
  },
  member_praise: {
    category: 'UTILITY',
    purpose: 'Tell a worker or shop that a customer confirmed good work or rated them well',
    body: {
      en: 'Good news: {{1}}',
      ta: 'நல்ல செய்தி: {{1}}',
    },
  },
  account_update: {
    category: 'UTILITY',
    purpose: "Tell a member a person's decision on a review or appeal, with the reason",
    body: {
      en: 'Update on your account: {{1}}. Reason: {{2}}',
      ta: 'உங்கள் கணக்கு பற்றிய தகவல்: {{1}}. காரணம்: {{2}}',
    },
  },
  appeal_question: {
    category: 'UTILITY',
    purpose: 'A person reviewing a member\'s appeal asks them for more detail before deciding',
    body: {
      en: 'About your appeal, our team asks: {{1}}\nPlease reply with your answer. We decide after reading it.',
      ta: 'உங்கள் மேல்முறையீடு பற்றி எங்கள் குழு கேட்கிறது: {{1}}\nஉங்கள் பதிலை அனுப்புங்கள். அதைப் படித்த பிறகு முடிவு செய்வோம்.',
    },
    buttons: { en: ['Reply'], ta: ['பதில்'] },
  },
  support_reply: {
    category: 'UTILITY',
    purpose: 'A person in our team answers a member (worker, shop, broker, house owner) who wrote to support',
    body: {
      en: 'Message from our team: {{1}}\nYou can answer here.',
      ta: 'எங்கள் குழுவிடமிருந்து: {{1}}\nஇங்கேயே பதில் அனுப்பலாம்.',
    },
    buttons: { en: ['Reply'], ta: ['பதில்'] },
  },
  job_update: {
    category: 'UTILITY',
    purpose: 'Tell a worker or shop already asked about a request that the customer changed it (time, urgent, details, photo)',
    body: {
      en: 'Update on the {{1}} request near {{2}}: {{3}}',
      ta: '{{2}} அருகிலுள்ள {{1}} கோரிக்கை பற்றிய புதுப்பிப்பு: {{3}}',
    },
  },
  weekly_summary: {
    category: 'UTILITY',
    purpose: "A worker's or shop's weekly summary: alerts, answered, jobs won, one tip",
    body: {
      en: '{{1}}\n{{2}}\n{{3}}\n{{4}}\nReply MY WEEK anytime.',
      ta: '{{1}}\n{{2}}\n{{3}}\n{{4}}\nஎப்போது வேண்டுமானாலும் MY WEEK அனுப்பவும்.',
    },
  },
  monthly_report: {
    category: 'UTILITY',
    purpose: "A member's monthly report: alerts, jobs, ESTIMATED earnings, rating (PDF p3)",
    body: {
      en: '{{1}}\n{{2}}\n{{3}}\n{{4}}\n{{5}}\n{{6}}\nReply MY SCORE anytime to see your full breakdown.',
      ta: '{{1}}\n{{2}}\n{{3}}\n{{4}}\n{{5}}\n{{6}}\nமுழு விவரத்திற்கு எப்போது வேண்டுமானாலும் MY SCORE அனுப்பவும்.',
    },
  },
  billing_notice: {
    category: 'UTILITY',
    purpose: "30 days' notice before a member is charged, with their own figures (PDF p2, p8)",
    body: {
      en: 'Notice: from {{1}}, {{2}}. {{3}}. The free tier stays open: {{4}}. You pay nothing until you have earned at least 10x the fee through us. Reply PLAN for details.',
      ta: 'அறிவிப்பு: {{1}} முதல், {{2}}. {{3}}. இலவசத் திட்டம் தொடரும்: {{4}}. எங்கள் மூலம் கட்டணத்தின் 10 மடங்கு சம்பாதிக்கும் வரை நீங்கள் எதுவும் செலுத்த வேண்டியதில்லை. விவரங்களுக்கு PLAN அனுப்பவும்.',
    },
  },
  wallet_low: {
    category: 'UTILITY',
    purpose: 'Wallet balance fell below ₹50 (PDF p8)',
    body: {
      en: 'Your wallet balance is ₹{{1}}. Top up (minimum ₹200) to keep getting full details. Reply TOPUP.',
      ta: 'உங்கள் வாலட் இருப்பு ₹{{1}}. முழு விவரங்களைத் தொடர்ந்து பெற டாப்-அப் செய்யவும் (குறைந்தது ₹200). TOPUP அனுப்பவும்.',
    },
  },
  plan_offer: {
    category: 'UTILITY',
    purpose: 'Wallet spend this month passed the monthly price: offer the switch (PDF p8)',
    body: {
      en: 'This month you have spent ₹{{1}} from your wallet — more than the ₹{{2}} monthly plan. Reply PLAN to switch and save.',
      ta: 'இந்த மாதம் உங்கள் வாலட்டிலிருந்து ₹{{1}} செலவழித்தீர்கள் — ₹{{2}} மாதத் திட்டத்தை விட அதிகம். மாறிச் சேமிக்க PLAN அனுப்பவும்.',
    },
  },
  shop_digest: {
    category: 'UTILITY',
    purpose: 'Daily digest of missed demand for free-tier shops (PDF p8)',
    body: {
      en: 'Yesterday {{1}} customers near you asked for items in your category. Paid shops get these live. Reply PLAN to see the options.',
      ta: 'நேற்று உங்கள் அருகில் {{1}} வாடிக்கையாளர்கள் உங்கள் வகைப் பொருட்களைக் கேட்டார்கள். கட்டணக் கடைகளுக்கு இவை உடனே வரும். விருப்பங்களுக்கு PLAN அனுப்பவும்.',
    },
  },
  lead_teaser: {
    category: 'UTILITY',
    purpose: 'Wallet broker: a lead without the contact; the contact is released (and charged) on Unlock',
    body: {
      en: 'New lead · {{1}}\nArea: {{2}}\nBudget: {{3}}\nUnlock the contact for ₹{{4}} from your wallet?',
      ta: 'புதிய தொடர்பு · {{1}}\nபகுதி: {{2}}\nபட்ஜெட்: {{3}}\nஉங்கள் வாலட்டிலிருந்து ₹{{4}}-க்கு தொடர்பைத் திறக்கவா?',
    },
    buttons: { en: ['Unlock contact'], ta: ['தொடர்பைத் திற'] },
  },
  admin_alert: {
    category: 'UTILITY',
    purpose: 'Tell an admin that something needs a person (counts only, no personal details)',
    body: {
      en: 'Household Agent: {{1}} new {{2}}. Please open the dashboard.',
      ta: 'Household Agent: {{1}} புதிய {{2}}. டாஷ்போர்டைத் திறக்கவும்.',
    },
  },
  verification_approved: {
    category: 'UTILITY',
    purpose: 'Tell a worker or shop their ID check passed',
    body: {
      en: 'Good news, {{1}}! You are now ID Verified as {{2}}. You will start getting requests near you.\nTip: send PHOTO to add your photo, which customers see when you say Available. Send OFF on days you cannot work, and ON when you are back.',
      ta: 'நல்ல செய்தி, {{1}}! நீங்கள் இப்போது {{2}} ஆக ID Verified. அருகிலுள்ள கோரிக்கைகள் உங்களுக்கு வரத் தொடங்கும்.\nகுறிப்பு: PHOTO அனுப்பி உங்கள் புகைப்படத்தைச் சேர்க்கவும்; நீங்கள் Available என்றதும் வாடிக்கையாளர்கள் அதைப் பார்ப்பார்கள். வேலை செய்ய முடியாத நாட்களில் OFF, திரும்ப வந்ததும் ON அனுப்பவும்.',
    },
    buttons: { en: ['Menu'], ta: ['மெனு'] },
  },
  verification_approved_owner: {
    category: 'UTILITY',
    purpose: 'Tell a house owner their ID check passed and that they can list now',
    body: {
      en: 'Good news, {{1}}! You are now ID Verified as {{2}}. You can list your property now: you get a Property ID and a printable sheet with a QR code, and people looking nearby see it with its photos and can enquire.',
      ta: 'நல்ல செய்தி, {{1}}! நீங்கள் இப்போது {{2}} ஆக ID Verified. இப்போதே உங்கள் சொத்தைப் பட்டியலிடலாம்: ஒரு Property ID-யும் QR குறியீட்டுடன் அச்சிடக்கூடிய தாளும் கிடைக்கும். அருகில் தேடுபவர்கள் அதைப் புகைப்படங்களுடன் பார்த்து விசாரிக்கலாம்.',
    },
    buttons: { en: ['List my property', 'Menu'], ta: ['சொத்தைப் பட்டியலிடு', 'மெனு'] },
  },
  verification_approved_broker: {
    category: 'UTILITY',
    purpose: 'Tell a broker their ID check passed and that they can list now',
    body: {
      en: 'Good news, {{1}}! You are now ID Verified as {{2}}. You can list properties now: each gets a Property ID and a printable sheet with a QR code. People searching nearby see your listings with photos; when someone chooses one, they get your number and you are told.',
      ta: 'நல்ல செய்தி, {{1}}! நீங்கள் இப்போது {{2}} ஆக ID Verified. இப்போதே சொத்துகளைப் பட்டியலிடலாம்: ஒவ்வொன்றுக்கும் ஒரு Property ID-யும் QR குறியீட்டுடன் அச்சிடக்கூடிய தாளும் கிடைக்கும். அருகில் தேடுபவர்கள் உங்கள் பட்டியல்களைப் புகைப்படங்களுடன் பார்ப்பார்கள்; ஒருவர் தேர்ந்தெடுத்தால் உங்கள் எண் அவருக்குக் கிடைக்கும், உங்களுக்கும் தெரிவிக்கப்படும்.',
    },
    buttons: { en: ['List a property', 'Menu'], ta: ['சொத்தைப் பட்டியலிடு', 'மெனு'] },
  },
  verification_approved_job_seeker: {
    category: 'UTILITY',
    purpose: 'Tell a job seeker their ID check passed and approved companies can now find them',
    body: {
      en: 'Good news, {{1}}! You are now ID Verified as {{2}}. Approved companies near you looking for your job roles will get your name and profile. Your number is shared only if you say yes to a company.\nSend JOBS to see or change your job roles, or to pause when you are not looking.',
      ta: 'நல்ல செய்தி, {{1}}! நீங்கள் இப்போது {{2}} ஆக ID Verified. உங்கள் வேலைப் பிரிவுகளுக்கு ஆள் தேடும் அருகிலுள்ள அங்கீகரிக்கப்பட்ட நிறுவனங்களுக்கு உங்கள் பெயரும் சுயவிவரமும் அனுப்பப்படும். ஒரு நிறுவனத்துக்கு நீங்கள் "ஆம்" என்றால் மட்டுமே உங்கள் எண் பகிரப்படும்.\nஉங்கள் வேலைப் பிரிவுகளைப் பார்க்க, மாற்ற அல்லது இடைநிறுத்த JOBS அனுப்பவும்.',
    },
    buttons: { en: ['My job profile', 'Menu'], ta: ['என் வேலை சுயவிவரம்', 'மெனு'] },
  },
  verification_approved_employer: {
    category: 'UTILITY',
    purpose: 'Tell a company its certificates and ID check were approved and it can find employees now',
    body: {
      en: 'Good news, {{1}}! {{2}} is now an approved company. You can find ID-verified candidates near you by job role: you get their name and profile link, and their number once they agree to talk to you.',
      ta: 'நல்ல செய்தி, {{1}}! {{2}} இப்போது அங்கீகரிக்கப்பட்ட நிறுவனம். அருகிலுள்ள ID சரிபார்க்கப்பட்ட நபர்களை வேலைப் பிரிவு வாரியாகத் தேடலாம்: அவர்களின் பெயரும் சுயவிவர இணைப்பும் கிடைக்கும்; அவர்கள் பேச ஒப்புக்கொண்டதும் எண் கிடைக்கும்.',
    },
    buttons: { en: ['Find employees', 'Menu'], ta: ['ஊழியர்களைத் தேடு', 'மெனு'] },
  },
  job_profile_shared: {
    category: 'UTILITY',
    purpose: "Tell a job seeker their profile was sent to an approved company (once per company)",
    body: {
      en: 'Your job profile was sent to {{1}}, an approved company, for a {{2}} job. If they want to talk to you, we will ask you first: your number is not shared without your yes.',
      ta: 'உங்கள் வேலை சுயவிவரம் அங்கீகரிக்கப்பட்ட நிறுவனமான {{1}}-க்கு {{2}} வேலைக்காக அனுப்பப்பட்டது. அவர்கள் பேச விரும்பினால் முதலில் உங்களிடம் கேட்போம்: உங்கள் "ஆம்" இல்லாமல் எண் பகிரப்படாது.',
    },
    buttons: { en: ['Not looking now'], ta: ['இப்போது தேடவில்லை'] },
  },
  job_contact_request: {
    category: 'UTILITY',
    purpose: 'Ask a job seeker whether to share their number with a company that wants to talk to them',
    body: {
      en: '{{1}}, an approved company near {{2}}, wants to talk to you about a {{3}} job. Share your phone number with them?',
      ta: '{{2}} அருகிலுள்ள அங்கீகரிக்கப்பட்ட நிறுவனமான {{1}}, {{3}} வேலை பற்றி உங்களிடம் பேச விரும்புகிறது. உங்கள் எண்ணை அவர்களுடன் பகிரவா?',
    },
    buttons: { en: ['Yes, share', 'No, thanks'], ta: ['ஆம், பகிர்', 'வேண்டாம்'] },
  },
  hiring_update: {
    category: 'UTILITY',
    purpose: "Tell a company a candidate's answer to its request to talk",
    body: { en: 'Hiring update: {{1}}', ta: 'பணியமர்த்தல் தகவல்: {{1}}' },
  },
  verification_rejected: {
    category: 'UTILITY',
    purpose: 'Tell a member their ID check did not pass, with the reason',
    body: {
      en: 'Sorry {{1}}, we could not verify your {{2}} registration: {{3}}. Tap "Join again" to try again.',
      ta: 'மன்னிக்கவும் {{1}}, உங்கள் {{2}} பதிவைச் சரிபார்க்க முடியவில்லை: {{3}}. மீண்டும் முயற்சிக்க "மீண்டும் சேர" என்பதைத் தட்டவும்.',
    },
    buttons: { en: ['Join again', 'Menu'], ta: ['மீண்டும் சேர', 'மெனு'] },
  },
} satisfies Record<string, TemplateDef>;

export type TemplateName = keyof typeof TEMPLATES;

/** The approval message for a member's role, with its buttons: owners and brokers can start listing at once. */
export function approvalMessage(role: string, lang: Lang, firstName: string, roleLabel: string): Outbound {
  if (role === 'owner') return templateMessage('verification_approved_owner', lang, [firstName, roleLabel], ['prop:go:list', 'nav:menu']);
  if (role === 'broker') return templateMessage('verification_approved_broker', lang, [firstName, roleLabel], ['prop:go:list', 'nav:menu']);
  if (role === 'job_seeker') return templateMessage('verification_approved_job_seeker', lang, [firstName, roleLabel], ['menu:jobs', 'nav:menu']);
  if (role === 'employer') return templateMessage('verification_approved_employer', lang, [firstName, roleLabel], ['hire:start', 'nav:menu']);
  return templateMessage('verification_approved', lang, [firstName, roleLabel], ['nav:menu']);
}

export function templateMessage(name: TemplateName, lang: Lang, params: string[], buttonIds: string[] = []): Outbound {
  const def: TemplateDef = TEMPLATES[name];
  const fallbackText = def.body[lang].replace(/\{\{(\d+)\}\}/g, (_, i) => params[Number(i) - 1] ?? '');
  const titles = def.buttons?.[lang] ?? [];
  const buttons: Button[] = titles.map((title, i) => ({ id: buttonIds[i] ?? `${name}:${i}`, title }));
  return { kind: 'template', name, lang, params, fallbackText, ...(buttons.length ? { buttons } : {}) };
}
