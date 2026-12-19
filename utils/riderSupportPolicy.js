function getRiderPolicyReply(message, language) {
  const text = String(message || '').toLowerCase().normalize('NFKC');
  const policies = [
    {
      match: /\b(founder|founders|owner|owners)\b|मालिक|फाउंडर|संस्थापक/,
      answers: {
        english: 'The company founders are focused entirely on the Rideup / Ride Hub platform, improving the rider experience, and expanding the service.',
        hindi: 'कंपनी के फाउंडर पूरी तरह से Rideup / Ride Hub प्लेटफॉर्म, राइडर अनुभव को बेहतर बनाने और सेवा के विस्तार पर ध्यान केंद्रित कर रहे हैं।',
        hinglish: 'Company ke founders poori tarah Rideup / Ride Hub platform, rider experience behtar banane aur service ke vistaar par dhyaan de rahe hain.',
      },
    },
    {
      match: /0\s*%|zero\s*percent|revenue|how (?:does|do) (?:the )?company earn|company (?:kaise|kis tarah) (?:kamati|kamata|kamaye)|aapko kya bachta|company ki kamai/,
      answers: {
        english: 'We do not take any share from riders’ earnings, so riders receive their full earnings. Company costs and revenue are managed through other sources such as merchant deals, subscriptions, and future services.',
        hindi: 'प्लेटफ़ॉर्म के तौर पर हम राइडर्स की कमाई से कोई हिस्सा नहीं लेते ताकि उन्हें पूरा पैसा मिले। कंपनी का खर्च और रेवेन्यू दूसरे जरियों, जैसे मर्चेंट डील्स, सब्सक्रिप्शन और फ्यूचर सर्विसेज से मैनेज किया जाता है।',
        hinglish: 'Platform ke taur par hum riders ki kamai se koi hissa nahi lete, taaki unhe poora paisa mile. Company ka kharch aur revenue merchant deals, subscriptions aur future services jaise doosre zariye se manage hota hai.',
      },
    },
    {
      match: /working hours|work hours|fixed (?:work )?time|fixed hours|minimum hours|login hours|shift timings?|flexible hours|kaam ke hours|kaam ka samay|kitne ghante|काम के घंटे|काम का समय|तय समय/,
      answers: {
        english: 'There are no fixed shifts or minimum login hours. You can start and stop working whenever you choose.',
        hindi: 'काम का कोई तय समय या न्यूनतम लॉग-इन घंटे नहीं हैं। आप अपनी मर्ज़ी से जब चाहें काम शुरू और बंद कर सकते हैं।',
        hinglish: 'Kaam ka koi fixed time ya minimum login hours nahi hain. Aap apni marzi se jab chahein kaam shuru ya band kar sakte hain.',
      },
    },
    {
      match: /other (?:delivery )?apps?|multiple apps?|another platform|other platforms?|dusre (?:delivery )?apps?|doosre (?:delivery )?apps?|dusre platforms?|doosre platforms?|ek saath.*apps?|दूसरे ऐप|दूसरे प्लेटफॉर्म/,
      answers: {
        english: 'Yes. You may work on Rideup / Ride Hub and other delivery or riding platforms according to your convenience.',
        hindi: 'हाँ। आप अपनी सुविधा के अनुसार Rideup / Ride Hub के साथ दूसरे डिलीवरी या राइडिंग प्लेटफॉर्म पर भी काम कर सकते हैं।',
        hinglish: 'Haan. Aap apni suvidha ke hisaab se Rideup / Ride Hub ke saath doosre delivery ya riding platforms par bhi kaam kar sakte hain.',
      },
    },
    {
      match: /abuse|abusive|misconduct|bad behaviour|bad behavior|badtameezi|gaali|gali-galauj|lifetime ban|blacklist|suspend|अनुचित व्यवहार|गाली|बदतमीज़ी|लाइफटाइम/,
      answers: {
        english: 'Abusive or inappropriate behavior toward company agents, support staff, or founders is not accepted and can result in permanent suspension or blacklisting of the rider ID.',
        hindi: 'कंपनी के एजेंट, सपोर्ट टीम या फाउंडर के साथ बदतमीज़ी, गाली-गलौज या अनुचित व्यवहार स्वीकार नहीं है। ऐसा करने पर राइडर ID हमेशा के लिए सस्पेंड या ब्लैकलिस्ट हो सकती है।',
        hinglish: 'Company agents, support team ya founders ke saath badtameezi, gaali-galauj ya galat vyavhaar allowed nahi hai. Isse rider ID permanently suspend ya blacklist ho sakti hai.',
      },
    },
    {
      match: /\binsurance\b|health insurance|accident insurance|bima|बीमा|इंश्योरेंस/,
      answers: {
        english: 'Rideup does not provide free insurance. You can purchase your own accident or health insurance directly through the app.',
        hindi: 'Rideup की तरफ़ से मुफ़्त इंश्योरेंस नहीं मिलता। आप अपना दुर्घटना या स्वास्थ्य बीमा ऐप के अंदर से खरीद सकते हैं।',
        hinglish: 'Rideup free insurance provide nahi karta. Aap apna accident ya health insurance app ke andar se khareed sakte hain.',
      },
    },
    {
      match: /documents?|aadhaar|aadhar|pan card|driving licen[cs]e|live selfie|kyc|दस्तावेज़|आधार|पैन कार्ड|ड्राइविंग लाइसेंस|सेल्फी/,
      answers: {
        english: 'To activate your rider account, you need an Aadhaar card, PAN card, your own driving licence, and a live selfie.',
        hindi: 'राइडर अकाउंट एक्टिवेट कराने के लिए आधार कार्ड, पैन कार्ड, आपका अपना ड्राइविंग लाइसेंस और लाइव सेल्फी ज़रूरी हैं।',
        hinglish: 'Rider account activate karne ke liye Aadhaar card, PAN card, aapka apna driving licence aur live selfie zaroori hai.',
      },
    },
    {
      match: /benefits?|incentives?|commission|per km|per kilomet(?:er|re)|per kilometer|rate|ai course|weather bonus|₹\s*10|10 rupees|लाभ|इंसेंटिव|कमिशन/,
      answers: {
        english: 'Rider benefits include lifetime 0% commission, free AI courses for riders’ children, and weather-based incentives. Rates can be up to ₹10 per kilometre; the maximum rate or incentive is not guaranteed for every delivery.',
        hindi: 'राइडर को लाइफटाइम 0% कमीशन, बच्चों के लिए मुफ़्त AI कोर्स और मौसम के हिसाब से इंसेंटिव मिलते हैं। दर ₹10 प्रति किलोमीटर तक हो सकती है; हर डिलीवरी पर अधिकतम दर या इंसेंटिव की गारंटी नहीं है।',
        hinglish: 'Rider benefits mein lifetime 0% commission, bachchon ke liye free AI courses aur weather-based incentives shamil hain. Rate ₹10 per kilometre tak ho sakta hai; har delivery par maximum rate ya incentive guaranteed nahi hai.',
      },
    },
  ];

  const policy = policies.find((item) => item.match.test(text));
  if (!policy) return null;
  const languageKey = language === 'english' ? 'english' : language === 'hinglish' ? 'hinglish' : 'hindi';
  return policy.answers[languageKey];
}

module.exports = { getRiderPolicyReply };
