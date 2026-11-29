import type { ChintuLanguage } from '../../../shared/locales';
import { defineForm } from './form-definition';
import { localizeForm } from './form-localization';

export const chintuDetailsForm = defineForm({
  id: 'chintu_details',
  version: 1,
  title: 'Tell Chintu a bit more',
  description: 'Share what you need help with after your call.',
  fields: [
    { id: 'business_name', kind: 'text', label: 'Business name' },
    { id: 'help_needed', kind: 'longText', label: 'How can Chintu help?', required: true },
  ],
});

const detailsCopy = {
  hi: {
    title: 'चिंटू को थोड़ा और बताएं',
    description: 'कॉल के बाद बताएं कि आपको किस काम में मदद चाहिए।',
    business: 'व्यवसाय का नाम',
    help: 'क्या मदद चाहिए?',
  },
  kn: {
    title: 'ಚಿಂಟುವಿಗೆ ಇನ್ನಷ್ಟು ವಿವರ ನೀಡಿ',
    description: 'ಕರೆಯ ನಂತರ ನಿಮಗೆ ಯಾವ ಸಹಾಯ ಬೇಕು ಎಂದು ತಿಳಿಸಿ.',
    business: 'ವ್ಯವಹಾರದ ಹೆಸರು',
    help: 'ಏನು ಸಹಾಯ ಬೇಕು?',
  },
  ta: {
    title: 'சிண்டுவிடம் இன்னும் கொஞ்சம் சொல்லுங்கள்',
    description: 'அழைப்புக்குப் பிறகு உங்களுக்கு என்ன உதவி தேவை எனக் கூறுங்கள்.',
    business: 'வணிகத்தின் பெயர்',
    help: 'என்ன உதவி தேவை?',
  },
  te: {
    title: 'చింటూకి మరికొంత వివరంగా చెప్పండి',
    description: 'కాల్ తర్వాత మీకు ఏ సహాయం కావాలో తెలియజేయండి.',
    business: 'వ్యాపార పేరు',
    help: 'ఏ సహాయం కావాలి?',
  },
  ml: {
    title: 'ചിന്റുവിനോട് കുറച്ചുകൂടി പറയൂ',
    description: 'കോളിന് ശേഷം നിങ്ങൾക്ക് എന്ത് സഹായം വേണമെന്ന് അറിയിക്കുക.',
    business: 'ബിസിനസ് പേര്',
    help: 'എന്ത് സഹായം വേണം?',
  },
  mr: {
    title: 'चिंटूला आणखी थोडे सांगा',
    description: 'कॉलनंतर तुम्हाला कशासाठी मदत हवी ते सांगा.',
    business: 'व्यवसायाचे नाव',
    help: 'काय मदत हवी?',
  },
  bn: {
    title: 'চিন্টুকে আরেকটু জানান',
    description: 'ফোনের পর আপনার কী সাহায্য দরকার তা জানান।',
    business: 'ব্যবসার নাম',
    help: 'কী সাহায্য চান?',
  },
  gu: {
    title: 'ચિન્ટુને થોડી વધુ માહિતી આપો',
    description: 'કૉલ પછી તમને શેમાં મદદ જોઈએ છે તે જણાવો.',
    business: 'વ્યવસાયનું નામ',
    help: 'શું મદદ જોઈએ?',
  },
  pa: {
    title: 'ਚਿੰਟੂ ਨੂੰ ਕੁਝ ਹੋਰ ਦੱਸੋ',
    description: 'ਕਾਲ ਤੋਂ ਬਾਅਦ ਦੱਸੋ ਕਿ ਤੁਹਾਨੂੰ ਕਿਸ ਚੀਜ਼ ਲਈ ਮਦਦ ਚਾਹੀਦੀ ਹੈ।',
    business: 'ਕਾਰੋਬਾਰ ਦਾ ਨਾਮ',
    help: 'ਕੀ ਮਦਦ ਚਾਹੀਦੀ ਹੈ?',
  },
  or: {
    title: 'ଚିଣ୍ଟୁଙ୍କୁ ଆଉ ଟିକିଏ କୁହନ୍ତୁ',
    description: 'ଫୋନ୍ କଲ୍ ପରେ ଆପଣଙ୍କୁ କେଉଁ ସହାୟତା ଦରକାର ଜଣାନ୍ତୁ।',
    business: 'ବ୍ୟବସାୟର ନାମ',
    help: 'କେଉଁ ସହାୟତା ଦରକାର?',
  },
  as: {
    title: 'চিন্টুক আৰু অলপ জনাওক',
    description: 'ফোনৰ পিছত আপোনাক কিহত সহায় লাগে জনাওক।',
    business: 'ব্যৱসায়ৰ নাম',
    help: 'কি সহায় লাগে?',
  },
  ur: {
    title: 'چنٹو کو کچھ اور بتائیں',
    description: 'فون کے بعد بتائیں کہ آپ کو کس کام میں مدد چاہیے۔',
    business: 'کاروبار کا نام',
    help: 'کیا مدد چاہیے؟',
  },
  en: {
    title: chintuDetailsForm.title,
    description: chintuDetailsForm.description,
    business: chintuDetailsForm.fields[0].label,
    help: chintuDetailsForm.fields[1].label,
  },
} satisfies Record<ChintuLanguage, { title: string; description: string; business: string; help: string }>;

export function localizeChintuDetailsForm(language: ChintuLanguage) {
  const { title, description, business, help } = detailsCopy[language];
  return localizeForm(chintuDetailsForm, language, {
    [language]: {
      title,
      description,
      fields: {
        business_name: { label: business },
        help_needed: { label: help },
      },
    },
  });
}
