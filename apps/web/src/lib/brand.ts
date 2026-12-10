// White label (DECISIONS.md D41, enterprise plans): an org's own name replaces the *platform's*
// name "zc8" -- in the header, the sidebar, page titles and every UI string (i18n t()) -- while the
// organization's name stays where it was. Set by the /$org route's beforeLoad from the org's public
// page (the API returns a brand only when the plan has white_label), cleared by the root route's on
// every navigation, so pages outside an org always say zc8.
let current: string | null = null;

export const PLATFORM_NAME = "zc8";
export const setPlatformBrand = (name: string | null | undefined) => {
  current = name?.trim() || null;
};
export const platformName = () => current ?? PLATFORM_NAME;

// "zc8" as a word, not as part of a host name (zc8.example.com, zc8.io stay as they are).
const WORD = /\bzc8\b(?![.\w-])/g;
export const brandText = (s: string) => (current ? s.replace(WORD, current) : s);
