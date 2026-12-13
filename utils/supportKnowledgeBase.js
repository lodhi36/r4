const SupportKnowledgeBase = require('../models/SupportKnowledgeBase');

/**
 * Comprehensive role-specific default Knowledge Base entries in English, Hindi, and Hinglish.
 * Admin can add, edit, disable, or delete entries anytime via Admin Panel -> Support -> Knowledge Base.
 */
const DEFAULT_SUPPORT_FAQS = [
  // ═══════════════════════════════════════════════════════════════
  // CUSTOMER FAQS
  // ═══════════════════════════════════════════════════════════════
  {
    seedKey: 'customer_how_to_order',
    role: 'customer',
    category: 'Orders',
    priority: 20,
    question: 'How to place or book an order on Ride Hub?',
    keywords: [
      'how to order',
      'book order',
      'place order',
      'order kaise kare',
      'order kaise karna hai',
      'mujhe order karna hai',
      'naya order',
      'buy item',
      'add to cart',
      'ऑर्डर कैसे करें',
      'ऑर्डर करना है',
    ],
    answerEn:
      'Ordering on Ride Hub is quick:\n1. Open the Home Screen and confirm your live GPS delivery address.\n2. Browse eligible stores within 5 km across Food, Grocery, Fashion, or Pharmacy.\n3. Add items to your cart, choose UPI / Card / Cash on Delivery, and confirm checkout!',
    answerHi:
      'Ride Hub पर ऑर्डर करना बहुत आसान है:\n1. होम स्क्रीन खोलें और अपना सही GPS डिलीवरी एड्रेस चुनें।\n2. 5 किमी के भीतर उपलब्ध Food, Grocery या अन्य ऑनलाइन स्टोर चुनें।\n3. पसंदीदा आइटम कार्ट में जोड़ें, UPI / Card या Cash on Delivery चुनें और ऑर्डर कन्फर्म करें!',
    answerHinglish:
      'Ride Hub par order karna bahut aasaan hai:\n1. Home Screen par apna delivery GPS address confirm karein.\n2. 5 km ke andar online stores (Food, Grocery, Pharmacy, Fashion) me se store chunein.\n3. Items cart me add karein, UPI / Card / COD choose karein aur order confirm karein!',
    actionSuggestion: null,
  },
  {
    seedKey: 'customer_payment_failed',
    role: 'customer',
    category: 'Payments',
    priority: 22,
    question: 'Payment failed or amount deducted from bank/UPI',
    keywords: [
      'payment failed',
      'money deducted',
      'amount debited',
      'paisa kat gaya',
      'paise kat gaye',
      'upi fail',
      'transaction failed',
      'razorpay failed',
      'payment issue',
      'पैसे कट गए',
      'पेमेंट फेल',
    ],
    answerEn:
      'If your payment failed after money was deducted, do not worry:\n• When an order is not confirmed due to a gateway failure, the bank automatically reverses the amount within 3–5 business days (often within 24 hours for UPI).\n• Check your Order History first before retrying. If it has been over 5 days, tap "Connect with Human Support" with your transaction ID.',
    answerHi:
      'यदि पेमेंट फेल हो गया और बैंक/UPI से पैसे कट गए हैं, तो चिंता न करें:\n• अनकन्फर्म ऑर्डर की राशि बैंक द्वारा 3–5 कार्य दिवसों (UPI में अक्सर 24 घंटे) में अपने आप वापस आ जाती है।\n• दोबारा पेमेंट करने से पहले Order History चेक करें। 5 दिन से ज्यादा होने पर ट्रांजैक्शन आईडी के साथ सपोर्ट से जुड़ें।',
    answerHinglish:
      'Agar payment fail hua aur paise kat gaye hain, to chinta na karein:\n• Order confirm na hone par kati hui rakam bank dwara 3–5 business days (UPI me aksar 24 ghante) me auto-refund ho jaati hai.\n• Dobara pay karne se pehle Order History check karein. 5 din se zyada ho gaye ho to transaction ID ke saath Human Support se baat karein.',
    actionSuggestion: 'TRANSFER_SUPPORT',
  },
  {
    seedKey: 'customer_refund_status',
    role: 'customer',
    category: 'Refunds',
    priority: 22,
    question: 'When will I get my refund / refund policy?',
    keywords: [
      'refund',
      'refund kab milega',
      'refund status',
      'money back',
      'paise wapas',
      'refund policy',
      'रिफंड',
      'पैसे वापस',
    ],
    answerEn:
      'Ride Hub Refund Policy & Timeline:\n• Store Declined / Cancelled Before Preparation: 100% full refund processed to original payment method (3–5 working days for Bank/Card, 24–48 hrs for UPI).\n• Cancelled After Food Preparation Started: Non-refundable due to perishable food cost.\n• Fashion / Non-Food Items: Full item price refunded minus delivery charge if applicable.',
    answerHi:
      'Ride Hub रिफंड पॉलिसी और समय:\n• स्टोर द्वारा अस्वीकार या तैयारी शुरू होने से पहले रद्द करने पर: 100% रिफंड (UPI: 24–48 घंटे, बैंक/कार्ड: 3–5 कार्य दिवस)।\n• खाना बनना शुरू होने के बाद कैंसिल करने पर फूड ऑर्डर नॉन-रिफंडेबल होता है।\n• अन्य सामान पर डिलीवरी शुल्क छोड़कर बाकी राशि रिफंड की जाती है।',
    answerHinglish:
      'Ride Hub Refund Policy & Timeline:\n• Store reject hone ya preparation shuru hone se pehle cancel par 100% refund milta hai (UPI me 24–48 hrs, Card/Bank me 3–5 business days).\n• Food banne ke baad cancel karne par refund nahi milta.\n• Kisi specific refund status check ke liye aap Human Support se jud sakte hain.',
    actionSuggestion: null,
  },
  {
    seedKey: 'customer_track_order',
    role: 'customer',
    category: 'Orders',
    priority: 25,
    question: 'How can I track my live order status?',
    keywords: [
      'track order',
      'where is my order',
      'order status',
      'mera order kahan hai',
      'order kaha pahuncha',
      'live location',
      'tracking',
      'मेरा ऑर्डर कहाँ है',
      'ऑर्डर ट्रैक',
    ],
    answerEn:
      'You can track your order in real time directly from the Active Order banner on the Customer Home Screen or in My Orders.\nIt shows live preparation progress, assigned delivery partner name, live GPS route on map, and estimated arrival time.',
    answerHi:
      'आप अपना ऑर्डर कस्टमर होम स्क्रीन के ऊपर दिख रहे Active Order कार्ड या My Orders सेक्शन से लाइव ट्रैक कर सकते हैं।\nयहाँ आपको स्टोर की तैयारी, डिलीवरी पार्टनर का नाम और मैप पर लाइव GPS रूट दिखाई देता है।',
    answerHinglish:
      'Aap apna order Customer Home Screen par dikhne wale Active Order card ya My Orders section se live track kar sakte hain.\nWahan store preparation, rider details aur map par live GPS route dikhta hai.',
    actionSuggestion: null,
  },
  {
    seedKey: 'customer_cancel_order',
    role: 'customer',
    category: 'Orders',
    priority: 24,
    question: 'How to cancel my order and cancellation charges?',
    keywords: [
      'cancel order',
      'order cancel',
      'cancel karna hai',
      'cancellation policy',
      'cancel charges',
      'ऑर्डर कैंसिल',
    ],
    answerEn:
      'To cancel an order:\n• Open your Active Order screen and tap Cancel before the store starts preparing.\n• If food preparation or pickup has started, cancellation may not qualify for a refund.\n• Need urgent help with an active order? Tap "Send Cancel Request to Support" below.',
    answerHi:
      'ऑर्डर कैंसिल करने के लिए:\n• स्टोर द्वारा तैयारी शुरू करने से पहले Active Order स्क्रीन से Cancel दबाएँ।\n• खाना बनना या पिकअप शुरू होने के बाद कैंसिल करने पर रिफंड लागू नहीं होता।\n• यदि कोई विशेष समस्या है, तो नीचे सपोर्ट कैंसिल रिक्वेस्ट बटन उपयोग करें।',
    answerHinglish:
      'Order cancel karne ke liye:\n• Store ke preparation shuru karne se pehle Active Order screen se Cancel button dabayein.\n• Food prepare ya pickup hone ke baad cancel karne par 0% refund policy laagu hoti hai.\n• Madad ke liye neeche Cancel Request / Support button use kar sakte hain.',
    actionSuggestion: 'CANCEL_REQUEST',
  },
  {
    seedKey: 'customer_delivery_late',
    role: 'customer',
    category: 'Delivery',
    priority: 21,
    question: 'My order delivery is late or delayed',
    keywords: [
      'delivery late',
      'order delayed',
      'taking too long',
      'der ho rahi hai',
      'kab aayega',
      'abhi tak nahi aaya',
      'slow delivery',
      'लेट हो गया',
      'देर हो रही',
    ],
    answerEn:
      'We sincerely apologize for the delay! Heavy traffic, weather conditions, or high store prep rush can sometimes add a few minutes.\n• Check live rider GPS movement on your Tracking screen.\n• You can also call the assigned partner directly from the order screen, or tap Connect with Human Support for immediate priority escalation.',
    answerHi:
      'देरी के लिए हमें खेद है! कभी-कभी ट्रैफिक, बारिश या स्टोर पर भीड़ के कारण थोड़ा अतिरिक्त समय लग सकता है।\n• ट्रैकिंग स्क्रीन पर राइडर की लाइव लोकेशन देखें या ऑर्डर पेज से कॉल करें।\n• यदि काफी अधिक देर हो रही है, तो तुरंत Human Support से जुड़ें।',
    answerHinglish:
      'Delivery late hone ke liye sorry! Traffic, weather ya store rush ki wajah se kabhi-kabhi extra time lag jaata hai.\n• Tracking screen par rider ki live GPS location check karein ya call karein.\n• Agar zyada der ho rahi hai, to neeche Human Support par tap karein.',
    actionSuggestion: 'TRANSFER_SUPPORT',
  },
  {
    seedKey: 'customer_account_otp',
    role: 'customer',
    category: 'Account',
    priority: 18,
    question: 'Account login, OTP not coming, or phone number change',
    keywords: [
      'otp not coming',
      'otp nahi aa raha',
      'login problem',
      'account issue',
      'change mobile',
      'phone number update',
      'logout',
      'लॉगिन',
      'ओटीपी',
    ],
    answerEn:
      'For OTP or Account issues:\n1. Ensure your 10-digit mobile number is entered correctly without +91 or leading 0.\n2. Check SMS signal and wait 30 seconds before tapping Resend OTP.\n3. You can update your registered mobile number securely via OTP from Profile -> Edit Profile -> Change Mobile Number.',
    answerHi:
      'OTP या अकाउंट समस्या के लिए:\n1. सुनिश्चित करें कि आपका 10-अंकों का मोबाइल नंबर सही है (बिना +91 या आगे 0 लगाए)।\n2. नेटवर्क जांचें और Resend OTP से पहले 30 सेकंड रुकें।\n3. नंबर बदलने के लिए Profile -> Edit Profile -> Change Mobile Number पर जाएं।',
    answerHinglish:
      'OTP ya Account dikkat ke liye:\n1. Check karein ki 10-digit mobile number sahi dala hai (bina +91 ya 0).\n2. Network signal check karein aur Resend OTP ke liye 30 seconds wait karein.\n3. Phone number badalne ke liye Profile -> Edit Profile -> Change Mobile Number par jayein.',
    actionSuggestion: null,
  },

  // ═══════════════════════════════════════════════════════════════
  // SUPPLIER / STORE PARTNER FAQS
  // ═══════════════════════════════════════════════════════════════
  {
    seedKey: 'supplier_online_offline',
    role: 'supplier',
    category: 'Store Setup',
    priority: 25,
    question: 'How to turn my Store Online or Offline?',
    keywords: [
      'store online',
      'go online',
      'store offline',
      'online offline',
      'toggle status',
      'store kaise chalu kare',
      'dukan online',
      'store kholna',
      'स्टोर ऑनलाइन',
      'ऑफलाइन',
    ],
    answerEn:
      'To go Online or Offline:\n• Tap the Online/Offline toggle at the top of your Store Home Dashboard.\n• Make sure your store approval is APPROVED and valid GPS store coordinates are saved so customers within 5 km and nearby Delivery Partners see your store instantly.',
    answerHi:
      'अपना स्टोर Online या Offline करने के लिए:\n• अपने Store Home Dashboard के ऊपर दिए गए Online/Offline टॉगल बटन को दबाएं।\n• ध्यान रखें कि आपका स्टोर Admin द्वारा APPROVED हो और सही स्टोर GPS लोकेशन सेव हो ताकि ग्राहकों और डिलीवरी पार्टनर को आपका स्टोर तुरंत दिखे।',
    answerHinglish:
      'Apna store Online ya Offline karne ke liye:\n• Store Dashboard ke upar Online/Offline toggle par tap karein.\n• Dhyaan rakhein ki store approval APPROVED ho aur valid store GPS location set ho, tabhi customers aur delivery partners ko store turant dikhega.',
    actionSuggestion: null,
  },
  {
    seedKey: 'supplier_add_product',
    role: 'supplier',
    category: 'Catalog',
    priority: 24,
    question: 'How to add, edit, or mark products in stock?',
    keywords: [
      'add product',
      'add item',
      'menu item',
      'upload product',
      'edit price',
      'item kaise add kare',
      'product add',
      'menu add',
      'नया आइटम',
      'प्रोडक्ट कैसे जोड़ें',
    ],
    answerEn:
      'To add or manage products:\n1. Open the Catalog / Menu tab in your Partner App.\n2. Tap "+ Add Product / Item", enter item name, price, category, veg/non-veg or variant details, and upload a clear photo.\n3. Save to publish instantly to customers! You can toggle item availability in/out of stock anytime.',
    answerHi:
      'नया प्रोडक्ट या मेन्यू आइटम जोड़ने के लिए:\n1. पार्टनर ऐप के Catalog / Menu टैब में जाएं।\n2. "+ Add Product / Item" दबाएं, नाम, कीमत, कैटेगरी और साफ फोटो अपलोड करें।\n3. Save करते ही आइटम ग्राहकों को तुरंत दिखने लगेगा।',
    answerHinglish:
      'Naya product ya menu item add karne ke liye:\n1. Partner App me Menu / Catalog tab kholein.\n2. "+ Add Product / Item" par tap karein, item name, price, category aur photo add karke Save karein.\n3. Aap kabhi bhi item ka price ya stock availability toggle kar sakte hain.',
    actionSuggestion: null,
  },
  {
    seedKey: 'supplier_store_approval',
    role: 'supplier',
    category: 'Store Setup',
    priority: 23,
    question: 'Store approval status & why customers cannot see my store?',
    keywords: [
      'store approval',
      'approved',
      'pending verification',
      'store not showing',
      'kyc',
      'approval kab hoga',
      'store dikh nahi raha',
      'अप्रूवल',
    ],
    answerEn:
      'Store Approval & Visibility Checklist:\n1. Your account approvalStatus must be APPROVED by Admin (usually reviewed within 24–48 hours).\n2. Ensure KYC documents, business category, and permanent store GPS coordinates are saved.\n3. Toggle your Store Status to ONLINE.\nIf your documents have been pending > 48 hours, tap Connect with Human Support.',
    answerHi:
      'स्टोर अप्रूवल और विज़िबिलिटी चेकलिस्ट:\n1. आपका स्टोर Admin द्वारा APPROVED होना ज़रूरी है (आमतौर पर 24–48 घंटे में)।\n2. आपकी कैटेगरी, दस्तावेज़ और स्टोर GPS लोकेशन पूरी तरह सेव होनी चाहिए।\n3. डैशबोर्ड पर Store Status को ONLINE रखें।',
    answerHinglish:
      'Store Approval & Visibility Checklist:\n1. Store Admin se APPROVED hona chahiye (generally 24–48 hrs me review hota hai).\n2. Business category aur store GPS coordinates saved hone chahiye.\n3. Dashboard par status ONLINE hona chahiye.\nZyada der ho rahi hai to Human Support se contact karein.',
    actionSuggestion: 'TRANSFER_SUPPORT',
  },
  {
    seedKey: 'supplier_payout_settlement',
    role: 'supplier',
    category: 'Payouts',
    priority: 22,
    question: 'Supplier payout, wallet settlement & withdrawal process',
    keywords: [
      'payout',
      'settlement',
      'withdraw',
      'earnings',
      'bank account',
      'paisa kab milega',
      'settlement kab aayega',
      'पेमेंट सेटलमेंट',
      'विथड्रॉ',
    ],
    answerEn:
      'Supplier Earnings & Payouts:\n• Completed order earnings reflect immediately in your Store Earnings / Pocket Balance.\n• Tap Withdraw Payout and enter your amount and verified bank/UPI details.\n• Admin reviews and settles payouts directly to your registered account within 24–48 business hours.',
    answerHi:
      'स्टोर कमाई और सेटलमेंट:\n• हर पूरे हुए ऑर्डर की कमाई तुरंत आपके Store Pocket Balance में जुड़ती है।\n• Withdraw बटन दबाकर अपनी UPI या बैंक डिटेल्स के साथ रिक्वेस्ट सबमिट करें।\n• अप्रूवल के बाद 24–48 घंटों में राशि आपके खाते में भेज दी जाती है।',
    answerHinglish:
      'Store Earnings & Settlement:\n• Har completed order ki kamai turant aapke Store Pocket Balance me add hoti hai.\n• Payout tab me Withdraw Request daalein aur bank/UPI details verify karein.\n• Admin approval ke baad 24–48 hours me payout credit ho jaata hai.',
    actionSuggestion: null,
  },
  {
    seedKey: 'supplier_update_location',
    role: 'supplier',
    category: 'GPS & App',
    priority: 24,
    question: 'How to update or fix my Store GPS location?',
    keywords: [
      'store location',
      'update location',
      'change address',
      'gps location',
      'map pin',
      'shop location',
      'लोकेशन अपडेट',
      'पता बदलना',
    ],
    answerEn:
      'To update your Store GPS Location:\n1. Stand physically at your shop entrance so device GPS is accurate.\n2. Open Store Profile -> Update Store Location -> Detect Current GPS / Pin on Map.\n3. Confirm & Save. Both Customers within 5 km and Delivery Partners will immediately see the updated pin on the live map!',
    answerHi:
      'स्टोर की सही GPS लोकेशन अपडेट करने के लिए:\n1. अपनी दुकान के मुख्य द्वार पर खड़े होकर फ़ोन का GPS ऑन करें।\n2. Store Profile -> Update Store Location -> Detect Current GPS दबाएं और Save करें।\n3. कस्टमर्स और राइडर्स को तुरंत आपकी सही लोकेशन मैप पर दिखने लगेगी।',
    answerHinglish:
      'Apne store ki GPS location update karne ke liye:\n1. Apni dukaan par khade hokar phone GPS ON karein.\n2. Store Profile -> Update Store Location par jayein aur Confirm & Save karein.\n3. Nayi location turant Customer aur Delivery Partner map par sync ho jayegi.',
    actionSuggestion: null,
  },

  // ═══════════════════════════════════════════════════════════════
  // DELIVERY PARTNER / RIDER FAQS
  // ═══════════════════════════════════════════════════════════════
  {
    seedKey: 'rider_online_offline',
    role: 'rider',
    category: 'Delivery',
    priority: 25,
    question: 'How to go Online / Offline for deliveries?',
    keywords: [
      'go online',
      'go offline',
      'rider online',
      'online nahi ho raha',
      'duty on',
      'online kaise ho',
      'ऑनलाइन कैसे हों',
      'ऑफलाइन',
    ],
    answerEn:
      'To go Online / Offline:\n1. Enable Location/GPS permission (Allow all the time / While using app) on your phone.\n2. Tap the single-click Online / Offline toggle button at the top of the Delivery Partner Home Screen.\n• Notice: There are no zone restrictions — you can go Online from any valid GPS location!',
    answerHi:
      'डिलीवरी के लिए Online / Offline होने के लिए:\n1. फ़ोन की Location/GPS अनुमति चालू रखें।\n2. डिलीवरी पार्टनर होम स्क्रीन के ऊपर दिए गए Online / Offline बटन को एक बार दबाएं।\n• आप किसी भी लोकेशन से बिना किसी ज़ोन पाबंदी के Online जा सकते हैं!',
    answerHinglish:
      'Delivery ke liye Online ya Offline hone ke liye:\n1. Phone ki GPS / Location permission ON rakhein.\n2. Rider Home Screen ke upar 1-click Online/Offline toggle dabayein.\n• Ab koi zone restriction nahi hai — aap kahin se bhi Online ho sakte hain!',
    actionSuggestion: null,
  },
  {
    seedKey: 'rider_no_requests',
    role: 'rider',
    category: 'Delivery',
    priority: 24,
    question: 'Why am I not receiving delivery requests / orders?',
    keywords: [
      'no orders',
      'no delivery request',
      'order nahi aa raha',
      'orders kyun nahi aa rahe',
      'request nahi mil rahi',
      'waiting for orders',
      'ऑर्डर नहीं आ रहा',
    ],
    answerEn:
      'If you are not receiving delivery requests:\n1. Confirm your toggle is GREEN (ONLINE) and you do not already have an active trip open.\n2. Check the live Map Hotspots & Store Cards on your Home Screen — move closer to active Online Stores (🔥 Guaranteed Order badges show waiting orders!).\n3. Check your Cash Limit in the Pocket tab (high unpaid cash balance can pause dispatch).\n4. Ensure background GPS and battery optimization exemption are enabled.',
    answerHi:
      'अगर आपको डिलीवरी ऑर्डर नहीं आ रहे हैं, तो ये बातें जांचें:\n1. आपका स्टेटस ONLINE (हरा) होना चाहिए।\n2. होम मैप पर दिख रहे Online Store Hotspots (खासकर 🔥 बैज वाले स्टोर) के पास जाएं।\n3. Pocket टैब में Cash Limit चेक करें — कैश लिमिट पूरी होने पर नए ऑर्डर रुक सकते हैं।\n4. GPS लोकेशन सही से अपडेट हो रही है यह सुनिश्चित करें।',
    answerHinglish:
      'Agar aapko delivery requests nahi aa rahi hain to yeh check karein:\n1. Aapka status ONLINE hona chahiye aur GPS ready hona chahiye.\n2. Map par dikhne wale Online Store Hotspots (aur 🔥 badge wale stores) ke paas jayein.\n3. Pocket tab me apni Cash Limit check karein — limit full hone par requests ruk sakti hain.\n4. Battery saver off rakhein taaki socket aur GPS active rahe.',
    actionSuggestion: null,
  },
  {
    seedKey: 'rider_earnings',
    role: 'rider',
    category: 'Payouts',
    priority: 23,
    question: 'How to view my delivery earnings, tips & incentives?',
    keywords: [
      'earnings',
      'kamai',
      'today earning',
      'tips',
      'incentive',
      'aaj ki kamai',
      'kitna kamaya',
      'कमाई',
      'पॉकेट',
    ],
    answerEn:
      'Every completed trip payout, rain surge bonus, and customer tip is credited automatically to your Pocket tab.\nTap the Pocket tab at the bottom to view Today Trips, Weekly Earnings, Pocket Balance, and full Transaction History.',
    answerHi:
      'हर पूरी की गई डिलीवरी की कमाई, रेन सर्ज बोनस और ग्राहक टिप सीधे आपके Pocket टैब में जुड़ती है।\nनीचे Pocket टैब खोलकर आप आज की ट्रिप्स, साप्ताहिक कमाई और पूरा लेन-देन देख सकते हैं।',
    answerHinglish:
      'Har completed delivery ki kamai, rain surge bonus aur customer tips seedhe aapke Pocket tab me add hoti hain.\nNeeche Pocket tab kholkar Today Trips, Weekly Earnings aur Transaction History dekh sakte hain.',
    actionSuggestion: null,
  },
  {
    seedKey: 'rider_payout',
    role: 'rider',
    category: 'Payouts',
    priority: 23,
    question: 'Rider payout withdrawal schedule & cash deposit',
    keywords: [
      'withdraw',
      'payout schedule',
      'bank transfer',
      'cash limit',
      'deposit',
      'paise kaise nikale',
      'विथड्रॉल',
      'कैश डिपॉजिट',
    ],
    answerEn:
      'Rider Payout & Cash Deposit:\n• Open the Pocket tab and tap Withdraw Payout to transfer eligible Pocket Balance to your UPI / Bank Account (Admin approves within 24–48 hrs).\n• If your Collected Cash exceeds the cash limit, tap Deposit Cash via UPI/GPay/PhonePe/Paytm inside Pocket to keep receiving COD orders.',
    answerHi:
      'राइडर पेआउट और कैश डिपॉज़िट:\n• Pocket टैब में Withdraw दबाकर अपनी कमाई UPI / बैंक खाते में ट्रांसफर करें।\n• यदि COD कैश लिमिट पूरी हो जाए, तो Pocket में Deposit Cash (UPI/GPay/PhonePe) से जमा करें ताकि नए ऑर्डर आते रहें।',
    answerHinglish:
      'Rider Payout & Cash Deposit:\n• Pocket tab me Withdraw par tap karke apni kamai UPI/Bank me transfer kar sakte hain (24–48 hrs processing).\n• COD cash limit badhne par Deposit Cash button se UPI/GPay/PhonePe ke zariye jama karein taaki naye orders milte rahein.',
    actionSuggestion: null,
  },
  {
    seedKey: 'rider_fix_gps',
    role: 'rider',
    category: 'GPS & App',
    priority: 24,
    question: 'How to fix GPS not working, wrong location, or offline map?',
    keywords: [
      'gps not working',
      'fix gps',
      'location unavailable',
      'locating position',
      'map not loading',
      'gps problem',
      'gps kaise thik kare',
      'लोकेशन एरर',
      'जीपीएस',
    ],
    answerEn:
      'To fix GPS & Map location issues:\n1. Turn on High Accuracy Location in Android Settings.\n2. Allow Location Permission ("Allow all the time" or "While using app") for Ride Hub.\n3. Disable Mock Location apps or VPNs.\n4. Step outdoors briefly and tap the GPS Recenter button on the bottom-right of the map.',
    answerHi:
      'GPS और मैप की समस्या ठीक करने के लिए:\n1. फ़ोन की Settings में Location / High Accuracy मोड चालू करें।\n2. Ride Hub ऐप को Location Permission (Allow always) दें।\n3. कोई Fake GPS / VPN बंद रखें।\n4. मैप के दाईं ओर नीचे दिए GPS Recenter बटन को दबाएं।',
    answerHinglish:
      'GPS aur Map location thik karne ke liye:\n1. Phone Settings me Location (High Accuracy) ON karein.\n2. Ride Hub app ko Location permission Allow karein.\n3. Fake GPS / VPN band rakhein.\n4. Khuli jagah aakar map ke bottom-right Recenter GPS button par tap karein.',
    actionSuggestion: null,
  },
  {
    seedKey: 'rider_delivery_assignment',
    role: 'rider',
    category: 'Delivery',
    priority: 22,
    question: 'How does delivery assignment & road hotspot routing work?',
    keywords: [
      'delivery assignment',
      'how assignment works',
      'order assign',
      'hotspot',
      'route',
      'order kaise milta hai',
      'ऑर्डर कैसे मिलता है',
    ],
    answerEn:
      'How Ride Hub Delivery Assignment works:\n• Orders are dispatched automatically to nearby Online Riders based on real-time GPS distance to the store.\n• Eligible Online Stores across all categories appear as live Map Hotspots with real Ola Maps road routes so you can position yourself near active stores.\n• Accepting within the 30-second alert assigns the trip exclusively to you.',
    answerHi:
      'डिलीवरी असाइनमेंट कैसे काम करता है:\n• नए ऑर्डर स्टोर के पास मौजूद Online Riders को असली GPS दूरी के आधार पर भेजे जाते हैं।\n• होम मैप पर सभी ऑनलाइन स्टोर्स के Live Hotspots और सड़क रूट दिखते हैं ताकि आप सक्रिय स्टोर्स के पास रह सकें।\n• 30 सेकंड के अलर्ट पर Accept करते ही ऑर्डर आपको असाइन हो जाता है।',
    answerHinglish:
      'Ride Hub Delivery Assignment kaise kaam karta hai:\n• Naye orders store ke sabse paas maujood Online Riders ko live GPS distance ke hisaab se milte hain.\n• Map par sabhi Online Stores ke live hotspots aur real road routes dikhte hain.\n• 30-second alert par Accept karte hi delivery aapko assign ho jaati hai.',
    actionSuggestion: null,
  },
  {
    seedKey: 'rider_emergency_handover',
    role: 'rider',
    category: 'Delivery',
    priority: 25,
    question: 'Vehicle breakdown, accident, or emergency order handover',
    keywords: [
      'emergency',
      'breakdown',
      'bike kharab',
      'puncture',
      'accident',
      'order transfer',
      'handover otp',
      'गाड़ी खराब',
    ],
    answerEn:
      'If you face a breakdown or emergency during an active delivery, you can transfer the active order with ZERO penalty to another nearby rider via our Smart Order Transfer.',
    answerHi:
      'यदि डिलीवरी के दौरान आपकी गाड़ी खराब हो जाए या कोई आपात स्थिति आए, तो आप बिना किसी पेनल्टी के Smart Order Transfer द्वारा ऑर्डर पास के दूसरे राइडर को ट्रांसफर कर सकते हैं।',
    answerHinglish:
      'Agar delivery ke dauran bike kharab ho jaye ya emergency aaye, to aap 0-penalty Smart Order Transfer se active order paas ke dusre rider ko handover kar sakte hain.',
    actionSuggestion: 'INITIATE_ORDER_TRANSFER',
  },
  {
    seedKey: 'all_human_support',
    role: 'all',
    category: 'General',
    priority: 15,
    question: 'Talk to human support agent / create support ticket',
    keywords: [
      'human support',
      'talk to agent',
      'customer care',
      'raise ticket',
      'support team',
      'agent se baat',
      'helpline',
      'कस्टमर केयर',
      'सपोर्ट',
    ],
    answerEn:
      'Need direct help from a human specialist? Tap "Connect with Human Support" below to immediately raise a priority ticket with your session context.',
    answerHi:
      'सीधे सपोर्ट एजेंट से बात करने के लिए नीचे "Connect with Human Support" बटन दबाएं — आपकी प्राथमिकता टिकट तुरंत बन जाएगी।',
    answerHinglish:
      'Seedhe Human Support executive se baat karne ke liye neeche "Connect with Human Support" button par tap karein — aapka ticket turant support team ke paas pahunch jayega.',
    actionSuggestion: 'TRANSFER_SUPPORT',
  },
];

let cachedKbEntries = null;
let cachedKbLoadedAt = 0;
const KB_CACHE_TTL_MS = 60 * 1000;

function invalidateKnowledgeBaseCache() {
  cachedKbEntries = null;
  cachedKbLoadedAt = 0;
}

async function ensureDefaultKnowledgeBase() {
  try {
    const existingCount = await SupportKnowledgeBase.countDocuments({});
    if (existingCount === 0) {
      await SupportKnowledgeBase.insertMany(
        DEFAULT_SUPPORT_FAQS.map((item) => ({ ...item, isDefaultSeed: true, isActive: true, updatedBy: 'system_seed' }))
      );
      invalidateKnowledgeBaseCache();
      console.log(`📚 [SUPPORT KB SEEDED] Inserted ${DEFAULT_SUPPORT_FAQS.length} default FAQs`);
    } else {
      // Backfill any newly introduced seedKeys that have never existed in DB only if count looks initial (< 5)
      if (existingCount < 5) {
        for (const faq of DEFAULT_SUPPORT_FAQS) {
          await SupportKnowledgeBase.updateOne(
            { seedKey: faq.seedKey },
            { $setOnInsert: { ...faq, isDefaultSeed: true, isActive: true, updatedBy: 'system_seed' } },
            { upsert: true }
          );
        }
        invalidateKnowledgeBaseCache();
      }
    }
  } catch (err) {
    console.warn('[SUPPORT KB SEED WARNING]:', err.message);
  }
}

async function getActiveKnowledgeEntries(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedKbEntries && now - cachedKbLoadedAt < KB_CACHE_TTL_MS) {
    return cachedKbEntries;
  }
  try {
    const docs = await SupportKnowledgeBase.find({ isActive: true })
      .sort({ priority: -1, updatedAt: -1 })
      .lean();
    cachedKbEntries = docs;
    cachedKbLoadedAt = now;
    return docs;
  } catch (err) {
    console.warn('[SUPPORT KB LOAD FALLBACK]:', err.message);
    return DEFAULT_SUPPORT_FAQS.map((f, idx) => ({ ...f, _id: `default_${idx}` }));
  }
}

function detectUserLanguage(text) {
  const raw = String(text || '');
  if (/[\u0900-\u097F]/.test(raw)) {
    return 'hindi';
  }
  const hinglishRx =
    /\b(kaise|kahan|kaha|kab|mera|meri|mere|karu|karo|karna|karein|chahiye|nahi|nhi|kyu|kyon|paisa|paise|kamai|aayega|ayega|dikkat|madad|batao|bataiye|nikale|nikalu|milega|abhi|hogaya|khula|khule|band|chalu|wapas|bhej|kya|hai|hain|hoon|mein|dukan|dukaan|thik|samasya|dhanyawad|shukriya|kitna|kitni|aaj)\b/i;
  if (hinglishRx.test(raw)) {
    return 'hinglish';
  }
  return 'english';
}

const STOP_WORDS = new Set([
  'i', 'me', 'my', 'we', 'you', 'your', 'the', 'a', 'an', 'is', 'are', 'was', 'were',
  'am', 'be', 'been', 'to', 'of', 'for', 'in', 'on', 'at', 'by', 'with', 'from',
  'and', 'or', 'can', 'do', 'does', 'did', 'will', 'would', 'should', 'could',
  'hai', 'hain', 'ho', 'hu', 'hoon', 'ka', 'ki', 'ke', 'ko', 'se', 'me', 'mein',
  'par', 'pe', 'kya', 'please', 'pls', 'plz', 'sir', 'ji', 'hi', 'hello', 'hey',
]);

function tokenizeMeaningful(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function isOneEditAway(first, second) {
  const firstChars = Array.from(first);
  const secondChars = Array.from(second);
  if (Math.abs(firstChars.length - secondChars.length) > 1) return false;

  let firstIndex = 0;
  let secondIndex = 0;
  let edits = 0;
  while (firstIndex < firstChars.length && secondIndex < secondChars.length) {
    if (firstChars[firstIndex] === secondChars[secondIndex]) {
      firstIndex += 1;
      secondIndex += 1;
      continue;
    }

    edits += 1;
    if (edits > 1) return false;
    if (
      firstChars[firstIndex + 1] === secondChars[secondIndex] &&
      firstChars[firstIndex] === secondChars[secondIndex + 1]
    ) {
      firstIndex += 2;
      secondIndex += 2;
    } else if (firstChars.length > secondChars.length) {
      firstIndex += 1;
    } else if (firstChars.length < secondChars.length) {
      secondIndex += 1;
    } else {
      firstIndex += 1;
      secondIndex += 1;
    }
  }

  if (firstIndex < firstChars.length || secondIndex < secondChars.length) edits += 1;
  return edits <= 1;
}

function canonicalRoleForKb(role) {
  const r = String(role || 'customer').toLowerCase().trim();
  if (['rider', 'delivery_partner', 'driver', 'provider'].includes(r)) return 'rider';
  if (['supplier', 'restaurant', 'seller_partner', 'seller', 'store', 'merchant'].includes(r)) return 'supplier';
  if (r === 'admin' || r === 'superadmin') return 'all';
  return 'customer';
}

function pickLocalizedAnswer(entry, lang) {
  if (!entry) return '';
  if (lang === 'hindi') {
    return entry.answerHi || entry.answerHinglish || entry.answerEn;
  }
  if (lang === 'hinglish') {
    return entry.answerHinglish || entry.answerHi || entry.answerEn;
  }
  return entry.answerEn || entry.answerHinglish || entry.answerHi;
}

/**
 * Matches user message against MongoDB Knowledge Base first (zero LLM calls on match).
 * Returns null if confidence is below threshold so hybrid controller invokes LLM or fallback cleanly.
 */
async function matchKnowledgeBase(query, role, preferredLang = null) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  if (!cleanQuery || cleanQuery.length < 3) return null;

  // Complex personal or multi-clause queries that need dynamic live order analysis still benefit from enrichment,
  // unless they clearly map to an FAQ.
  const normRole = canonicalRoleForKb(role);
  const lang = preferredLang || detectUserLanguage(query);
  const entries = await getActiveKnowledgeEntries();
  if (!entries || entries.length === 0) return null;

  const queryTokens = tokenizeMeaningful(cleanQuery);
  let bestMatch = null;
  let bestScore = 0;

  for (const entry of entries) {
    const entryRole = String(entry.role || 'all').toLowerCase();
    if (entryRole !== 'all' && normRole !== 'all' && entryRole !== normRole) {
      continue;
    }

    let score = 0;
    const roleBoost = entryRole === normRole ? 0.08 : 0;

    // 1. Exact/Substring phrase matching on keywords and question
    const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
    let phraseHitScore = 0;
    for (const kwRaw of keywords) {
      const kw = String(kwRaw || '').toLowerCase().trim();
      if (!kw) continue;
      if (cleanQuery === kw || cleanQuery === String(entry.question || '').toLowerCase().trim()) {
        phraseHitScore = Math.max(phraseHitScore, 1.0);
      } else if (kw.length >= 4 && cleanQuery.includes(kw)) {
        // Longer matching phrases yield stronger confidence
        const weight = Math.min(0.95, 0.55 + kw.split(/\s+/).length * 0.14);
        phraseHitScore = Math.max(phraseHitScore, weight);
      }
    }

    // 2. Token overlap similarity across question + keywords
    const docCorpus = `${entry.question || ''} ${keywords.join(' ')}`;
    const docTokens = new Set(tokenizeMeaningful(docCorpus));
    let matchedTokens = 0;
    for (const qt of queryTokens) {
      if (docTokens.has(qt)) {
        matchedTokens += 1;
      } else {
        // Match short prefixes and one-character/transposed typos without requiring exact keywords.
        for (const dt of docTokens) {
          if (
            (dt.length >= 3 && qt.length >= 3 && (dt.startsWith(qt) || qt.startsWith(dt))) ||
            (dt.length >= 4 && qt.length >= 4 && isOneEditAway(dt, qt))
          ) {
            matchedTokens += 0.65;
            break;
          }
        }
      }
    }

    const tokenRatio = queryTokens.length > 0 ? matchedTokens / queryTokens.length : 0;
    const tokenOverlapScore = matchedTokens >= 1.5 ? Math.min(0.85, tokenRatio * 0.6 + matchedTokens * 0.12) : matchedTokens * 0.22;

    score = Math.max(phraseHitScore, tokenOverlapScore) + roleBoost;

    // Slight tiebreaker for higher priority entries
    const priorityBonus = Math.min(0.05, (Number(entry.priority) || 10) * 0.001);
    score += priorityBonus;

    if (score > bestScore) {
      bestScore = score;
      bestMatch = entry;
    }
  }

  // Require solid confidence (>= 0.55) so truly unknown/out-of-scope queries route to LLM / fallback cleanly
  if (!bestMatch || bestScore < 0.55) {
    return null;
  }

  return {
    entry: bestMatch,
    score: Number(bestScore.toFixed(3)),
    language: lang,
    reply: pickLocalizedAnswer(bestMatch, lang),
    actionSuggestion: bestMatch.actionSuggestion || null,
  };
}

module.exports = {
  DEFAULT_SUPPORT_FAQS,
  ensureDefaultKnowledgeBase,
  invalidateKnowledgeBaseCache,
  getActiveKnowledgeEntries,
  detectUserLanguage,
  canonicalRoleForKb,
  pickLocalizedAnswer,
  matchKnowledgeBase,
};

