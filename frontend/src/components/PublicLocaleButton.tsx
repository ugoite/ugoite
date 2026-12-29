import { UiIcon } from "~/components/UiIcon";
import { type Locale, locale, setLocale, t } from "~/lib/i18n";
import { writeLocalPreferences } from "~/lib/preferences-local";

/** Icon-only locale switch for routes shown before sign-in. */
export function PublicLocaleButton() {
  const nextLocale = (): Locale => locale() === "en" ? "ja" : "en";
  const label = () =>
    t(
      nextLocale() === "ja"
        ? "settings.language.japanese"
        : "settings.language.english",
    );

  const switchLocale = () => {
    const next = nextLocale();
    writeLocalPreferences({ locale: next });
    setLocale(next);
  };

  return (
    <button
      type="button"
      class="publicLocaleButton"
      aria-label={label()}
      title={label()}
      onClick={switchLocale}
    >
      <UiIcon name="translate" />
    </button>
  );
}
