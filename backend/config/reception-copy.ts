import type { ChintuLanguage } from '../../shared/locales';

interface ReceptionCopy {
  recordingNotice: string;
  namePrompt: string;
  cityPrompt: string;
  whatsappPermissionPrompt: string;
  retryPrompt: string;
}

/** Draft for native-speaker and 8 kHz phone playback review before activation. */
export const receptionCopy = {
  hi: {
    retryPrompt: 'माफ़ कीजिए, जवाब देने में दिक्कत हुई। क्या आप फिर से कहेंगे?',
    recordingNotice: 'यह कॉल रिकॉर्ड की जा सकती है। बिना रिकॉर्डिंग के बात जारी रखने के लिए दो दबाएँ।',
    namePrompt: 'आपका नाम क्या है?',
    cityPrompt: 'आप किस शहर या इलाके से फ़ोन कर रहे हैं?',
    whatsappPermissionPrompt:
      'क्या मैं इसी फ़ोन नंबर पर WhatsApp से जानकारी का एक छोटा फ़ॉर्म भेज सकता हूँ? कृपया हाँ या ना कहें।',
  },
  kn: {
    retryPrompt: 'ಕ್ಷಮಿಸಿ, ಉತ್ತರಿಸಲು ತೊಂದರೆಯಾಯಿತು. ಮತ್ತೊಮ್ಮೆ ಹೇಳುತ್ತೀರಾ?',
    recordingNotice: 'ಈ ಕರೆಯನ್ನು ರೆಕಾರ್ಡ್ ಮಾಡಬಹುದು. ರೆಕಾರ್ಡಿಂಗ್ ಇಲ್ಲದೆ ಮಾತು ಮುಂದುವರಿಸಲು ಎರಡನ್ನು ಒತ್ತಿ.',
    namePrompt: 'ನಿಮ್ಮ ಹೆಸರು ಏನು?',
    cityPrompt: 'ನೀವು ಯಾವ ನಗರ ಅಥವಾ ಪ್ರದೇಶದಿಂದ ಕರೆ ಮಾಡುತ್ತಿದ್ದೀರಿ?',
    whatsappPermissionPrompt:
      'ನೀವು ಕರೆ ಮಾಡುತ್ತಿರುವ ಈ ಸಂಖ್ಯೆಗೆ WhatsApp ಮೂಲಕ ಒಂದು ಚಿಕ್ಕ ಮಾಹಿತಿ ಫಾರ್ಮ್ ಕಳುಹಿಸಬಹುದೇ? ದಯವಿಟ್ಟು ಹೌದು ಅಥವಾ ಇಲ್ಲ ಎಂದು ಹೇಳಿ.',
  },
  ta: {
    retryPrompt: 'மன்னிக்கவும், பதிலளிப்பதில் சிக்கல் ஏற்பட்டது. மீண்டும் சொல்ல முடியுமா?',
    recordingNotice: 'இந்த அழைப்பு பதிவு செய்யப்படலாம். பதிவு இல்லாமல் உரையாடலைத் தொடர இரண்டை அழுத்துங்கள்.',
    namePrompt: 'உங்கள் பெயர் என்ன?',
    cityPrompt: 'நீங்கள் எந்த நகரம் அல்லது பகுதியிலிருந்து அழைக்கிறீர்கள்?',
    whatsappPermissionPrompt:
      'நீங்கள் அழைக்கும் இந்த எண்ணுக்கு WhatsApp மூலம் ஒரு சிறிய விவரப் படிவத்தை அனுப்பலாமா? தயவுசெய்து ஆம் அல்லது இல்லை என்று சொல்லுங்கள்.',
  },
  te: {
    retryPrompt: 'క్షమించండి, జవాబు చెప్పడంలో ఇబ్బంది వచ్చింది. మళ్లీ చెబుతారా?',
    recordingNotice: 'ఈ కాల్ రికార్డ్ కావచ్చు. రికార్డింగ్ లేకుండా మాట్లాడటం కొనసాగించడానికి రెండు నొక్కండి.',
    namePrompt: 'మీ పేరు ఏమిటి?',
    cityPrompt: 'మీరు ఏ నగరం లేదా ప్రాంతం నుంచి కాల్ చేస్తున్నారు?',
    whatsappPermissionPrompt:
      'మీరు కాల్ చేస్తున్న ఈ నంబర్‌కు WhatsApp ద్వారా ఒక చిన్న వివరాల ఫారమ్ పంపవచ్చా? దయచేసి అవును లేదా కాదు అని చెప్పండి.',
  },
  ml: {
    retryPrompt: 'ക്ഷമിക്കണം, മറുപടി പറയാൻ ബുദ്ധിമുട്ടുണ്ടായി. ഒന്നുകൂടി പറയാമോ?',
    recordingNotice: 'ഈ കോൾ റെക്കോർഡ് ചെയ്തേക്കാം. റെക്കോർഡിംഗ് ഇല്ലാതെ സംഭാഷണം തുടരാൻ രണ്ട് അമർത്തുക.',
    namePrompt: 'നിങ്ങളുടെ പേര് എന്താണ്?',
    cityPrompt: 'ഏത് നഗരത്തിൽ നിന്നോ പ്രദേശത്തുനിന്നോ ആണ് നിങ്ങൾ വിളിക്കുന്നത്?',
    whatsappPermissionPrompt:
      'നിങ്ങൾ വിളിക്കുന്ന ഈ നമ്പറിലേക്ക് WhatsApp വഴി വിവരങ്ങൾക്കായി ഒരു ചെറിയ ഫോം അയക്കട്ടേ? ദയവായി അതെ അല്ലെങ്കിൽ ഇല്ല എന്ന് പറയൂ.',
  },
  mr: {
    retryPrompt: 'माफ करा, उत्तर देताना अडचण आली. पुन्हा सांगाल का?',
    recordingNotice: 'हा कॉल रेकॉर्ड केला जाऊ शकतो. रेकॉर्डिंगशिवाय बोलणं सुरू ठेवण्यासाठी दोन दाबा.',
    namePrompt: 'तुमचं नाव काय आहे?',
    cityPrompt: 'तुम्ही कोणत्या शहरातून किंवा भागातून फोन करत आहात?',
    whatsappPermissionPrompt:
      'तुम्ही ज्या नंबरवरून फोन करत आहात, त्याच नंबरवर WhatsApp वर एक छोटा माहितीचा फॉर्म पाठवू का? कृपया हो किंवा नाही म्हणा.',
  },
  bn: {
    retryPrompt: 'দুঃখিত, উত্তর দিতে সমস্যা হয়েছে। আরেকবার বলবেন?',
    recordingNotice: 'এই কলটি রেকর্ড করা হতে পারে। রেকর্ডিং ছাড়া কথা চালিয়ে যেতে দুই চাপুন।',
    namePrompt: 'আপনার নাম কী?',
    cityPrompt: 'আপনি কোন শহর বা এলাকা থেকে ফোন করছেন?',
    whatsappPermissionPrompt:
      'আপনি যে নম্বর থেকে ফোন করছেন, সেই নম্বরে WhatsApp-এ তথ্য দেওয়ার একটি ছোট ফর্ম পাঠাতে পারি কি? দয়া করে হ্যাঁ বা না বলুন।',
  },
  gu: {
    retryPrompt: 'માફ કરશો, જવાબ આપવામાં મુશ્કેલી થઈ. ફરી કહેશો?',
    recordingNotice: 'આ કૉલ રેકૉર્ડ થઈ શકે છે. રેકૉર્ડિંગ વગર વાત ચાલુ રાખવા માટે બે દબાવો.',
    namePrompt: 'તમારું નામ શું છે?',
    cityPrompt: 'તમે કયા શહેર અથવા વિસ્તારમાંથી ફોન કરી રહ્યા છો?',
    whatsappPermissionPrompt:
      'તમે જે નંબર પરથી ફોન કરી રહ્યા છો, એ નંબર પર WhatsApp દ્વારા વિગતો માટે એક નાનું ફોર્મ મોકલું? કૃપા કરીને હા અથવા ના કહો.',
  },
  pa: {
    retryPrompt: 'ਮਾਫ਼ ਕਰਨਾ, ਜਵਾਬ ਦੇਣ ਵਿੱਚ ਦਿੱਕਤ ਆਈ। ਦੁਬਾਰਾ ਕਹੋਗੇ?',
    recordingNotice: 'ਇਹ ਕਾਲ ਰਿਕਾਰਡ ਕੀਤੀ ਜਾ ਸਕਦੀ ਹੈ। ਬਿਨਾਂ ਰਿਕਾਰਡਿੰਗ ਦੇ ਗੱਲ ਜਾਰੀ ਰੱਖਣ ਲਈ ਦੋ ਦਬਾਓ।',
    namePrompt: 'ਤੁਹਾਡਾ ਨਾਮ ਕੀ ਹੈ?',
    cityPrompt: 'ਤੁਸੀਂ ਕਿਸ ਸ਼ਹਿਰ ਜਾਂ ਇਲਾਕੇ ਤੋਂ ਫ਼ੋਨ ਕਰ ਰਹੇ ਹੋ?',
    whatsappPermissionPrompt:
      'ਤੁਸੀਂ ਜਿਸ ਨੰਬਰ ਤੋਂ ਫ਼ੋਨ ਕਰ ਰਹੇ ਹੋ, ਕੀ ਮੈਂ ਉਸੇ ਨੰਬਰ ’ਤੇ WhatsApp ਰਾਹੀਂ ਜਾਣਕਾਰੀ ਲਈ ਇੱਕ ਛੋਟਾ ਫਾਰਮ ਭੇਜ ਸਕਦਾ ਹਾਂ? ਕਿਰਪਾ ਕਰਕੇ ਹਾਂ ਜਾਂ ਨਹੀਂ ਕਹੋ।',
  },
  or: {
    retryPrompt: 'କ୍ଷମା କରନ୍ତୁ, ଉତ୍ତର ଦେବାରେ ଅସୁବିଧା ହେଲା। ଆଉଥରେ କହିବେ କି?',
    recordingNotice: 'ଏହି କଲ୍ ରେକର୍ଡ ହୋଇପାରେ। ରେକର୍ଡିଂ ବିନା କଥା ଜାରି ରଖିବାକୁ ଦୁଇ ଦବାନ୍ତୁ।',
    namePrompt: 'ଆପଣଙ୍କ ନାମ କ’ଣ?',
    cityPrompt: 'ଆପଣ କେଉଁ ସହର କିମ୍ବା ଅଞ୍ଚଳରୁ ଫୋନ୍ କରୁଛନ୍ତି?',
    whatsappPermissionPrompt:
      'ଆପଣ ଯେଉଁ ନମ୍ବରରୁ ଫୋନ୍ କରୁଛନ୍ତି, ସେହି ନମ୍ବରକୁ WhatsApp ମାଧ୍ୟମରେ ତଥ୍ୟ ପାଇଁ ଏକ ଛୋଟ ଫର୍ମ ପଠାଇପାରିବି କି? ଦୟାକରି ହଁ କିମ୍ବା ନା କୁହନ୍ତୁ।',
  },
  as: {
    retryPrompt: 'ক্ষমা কৰিব, উত্তৰ দিবলৈ অসুবিধা হ’ল। আকৌ এবাৰ ক’ব নেকি?',
    recordingNotice: 'এই ফোনকলটো ৰেকৰ্ড কৰা হ’ব পাৰে। ৰেকৰ্ডিং নোহোৱাকৈ কথা আগবঢ়াবলৈ দুই নম্বৰটো টিপক।',
    namePrompt: 'আপোনাৰ নাম কি?',
    cityPrompt: 'আপুনি কোনখন চহৰ বা কোনটো অঞ্চলৰ পৰা ফোন কৰিছে?',
    whatsappPermissionPrompt:
      'আপুনি যিটো নম্বৰৰ পৰা ফোন কৰিছে, সেই নম্বৰটোলৈ WhatsApp-ত তথ্যৰ বাবে এখন সৰু ফৰ্ম পঠিয়াব পাৰোঁনে? অনুগ্ৰহ কৰি হয় বা নহয় বুলি কওক।',
  },
  ur: {
    retryPrompt: 'معاف کیجیے، جواب دینے میں دقت ہوئی۔ کیا آپ دوبارہ کہیں گے؟',
    recordingNotice: 'یہ کال ریکارڈ کی جا سکتی ہے۔ ریکارڈنگ کے بغیر بات جاری رکھنے کے لیے دو دبائیں۔',
    namePrompt: 'آپ کا نام کیا ہے؟',
    cityPrompt: 'آپ کس شہر یا علاقے سے فون کر رہے ہیں؟',
    whatsappPermissionPrompt:
      'آپ جس نمبر سے فون کر رہے ہیں، کیا میں اسی نمبر پر WhatsApp کے ذریعے معلومات کے لیے ایک مختصر فارم بھیج دوں؟ براہِ کرم ہاں یا نہیں کہیں۔',
  },
  en: {
    retryPrompt: 'Sorry, I had trouble answering. Could you say that again?',
    recordingNotice: 'This call may be recorded. To continue without recording, press two.',
    namePrompt: 'What is your name?',
    cityPrompt: 'Which city or area are you calling from?',
    whatsappPermissionPrompt:
      'May I send a short details form on WhatsApp to the number you are calling from? Please say yes or no.',
  },
} as const satisfies Record<ChintuLanguage, ReceptionCopy>;
