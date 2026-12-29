import { useNavigate } from "@solidjs/router";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { PublicBrandArt } from "~/components/PublicBrandArt";
import { PublicLocaleButton } from "~/components/PublicLocaleButton";
import { authApi } from "~/lib/ugoite-client";
import { t } from "~/lib/i18n";

export default function IndexRoute() {
  const navigate = useNavigate();
  const [checkingSession, setCheckingSession] = createSignal(true);
  let cancelled = false;

  onCleanup(() => cancelled = true);
  onMount(() => {
    void authApi.getSession().then((session) => {
      if (cancelled) return;
      if (session.authenticated) {
        navigate("/spaces", { replace: true });
      }
    }).catch(() => {
      // Visitors can still continue to the explicit sign-in route.
    }).finally(() => {
      if (!cancelled) setCheckingSession(false);
    });
  });

  return (
    <main class="publicShell expressiveAuthShell">
      <PublicLocaleButton />
      <section class="publicCard expressiveAuthCard loginPanel">
        <PublicBrandArt />
        <h1 class="loginBrand">
          Ugoite
        </h1>
        <Show when={checkingSession()}>
          <p class="loginStatus" role="status" aria-live="polite">
            {t("loginPage.checkingSession")}
          </p>
        </Show>
        <a
          class="btn primary"
          href="/login"
          ref={(element) => {
            queueMicrotask(() => element.focus());
          }}
        >
          {t("nav.login")}
        </a>
      </section>
    </main>
  );
}
