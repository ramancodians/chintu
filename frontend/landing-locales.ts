import { chintuLanguage, chintuLanguages, chintuLocales, type ChintuLanguage } from '../shared/locales';
import { landingCopy, type LandingCopyKey } from './landing-copy';

const preferenceKey = 'chintu-language';
const select = document.querySelector<HTMLSelectElement>('#landing-language')!;
const picker = document.querySelector<HTMLElement>('#locale-picker')!;
const copyElements = document.querySelectorAll<HTMLElement>('[data-copy]');
const copyImages = document.querySelectorAll<HTMLImageElement>('img[data-copy-alt]');
const description = document.querySelector<HTMLMetaElement>('meta[name="description"]')!;

function copyFor(language: ChintuLanguage, key: string | undefined): string | undefined {
  return key && Object.hasOwn(landingCopy[language], key)
    ? landingCopy[language][key as LandingCopyKey]
    : undefined;
}

function preferredLanguage(): ChintuLanguage {
  const fromLink = chintuLanguage(new URL(window.location.href).searchParams.get('lang'));
  if (fromLink) return fromLink;
  try {
    const saved = chintuLanguage(window.localStorage.getItem(preferenceKey));
    if (saved) return saved;
  } catch {
    // A browser may decline storage in a private or restricted context.
  }
  return navigator.languages.map(chintuLanguage).find((language) => language !== undefined) ?? 'en';
}

function renderLanguage(language: ChintuLanguage) {
  const { locale, direction } = chintuLocales[language];
  document.documentElement.lang = locale;
  document.documentElement.dir = direction;
  document.title = landingCopy[language].name;
  description.content = landingCopy[language].intro;
  for (const element of copyElements) {
    const value = copyFor(language, element.dataset.copy);
    if (value) element.textContent = value;
  }
  for (const image of copyImages) {
    const value = copyFor(language, image.dataset.copyAlt);
    if (value) image.alt = value;
  }
  select.value = language;
}

for (const language of chintuLanguages) {
  const { label, locale, direction } = chintuLocales[language];
  const option = new Option(label, language);
  option.lang = locale;
  option.dir = direction;
  select.add(option);
}

select.addEventListener('change', () => {
  const language = chintuLanguage(select.value);
  if (!language) return;
  renderLanguage(language);
  const current = new URL(window.location.href);
  current.searchParams.set('lang', language);
  window.history.replaceState(window.history.state, '', current);
  try {
    window.localStorage.setItem(preferenceKey, language);
  } catch {
    // Rendering and the language link still work without storage.
  }
});

renderLanguage(preferredLanguage());
picker.hidden = false;
