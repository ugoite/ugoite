import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "solid-js";
import { createEffect, createSignal, onCleanup, Show, untrack } from "solid-js";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { authApi } from "~/lib/auth-api";
import { t } from "~/lib/i18n";
import {
  buildLoginPath,
  consumePendingLoginPath,
  isProtectedRoute,
} from "~/lib/auth-route";

type AuthState = "checking" | "authenticated" | "unavailable";

export function AuthGate(props: { children: JSX.Element }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [authState, setAuthState] = createSignal<AuthState>("checking");
  const [authorizedPath, setAuthorizedPath] = createSignal<string>();
  // Once a session is admitted, later protected-route navigations recheck
  // in the background without unmounting the admitted tree: only the
  // route that failed its check changes, never the whole app. Entering a
  // public route (for example returning to /login after sign-out) is an
  // auth boundary again, so admission resets there.
  const [entered, setEntered] = createSignal(false);
  let requestId = 0;

  onCleanup(() => ++requestId);

  const checkSession = (pathname: string, search: string) => {
    const currentPath = `${pathname}${search}`;
    const currentRequestId = ++requestId;
    // Untracked: admission changes from this check must not retrigger the
    // route effect that invoked it.
    if (!untrack(() => entered())) {
      setAuthState("checking");
      setAuthorizedPath(undefined);
    }

    void authApi.getSession().then((session) => {
      if (currentRequestId !== requestId) return;
      if (session.authenticated) {
        const pendingLoginPath = consumePendingLoginPath();
        if (pendingLoginPath && pendingLoginPath !== currentPath) {
          navigate(pendingLoginPath, { replace: true });
          return;
        }
        setAuthState("authenticated");
        setEntered(true);
        setAuthorizedPath(currentPath);
        return;
      }
      setEntered(false);
      setAuthState("checking");
      navigate(buildLoginPath(pathname, search), { replace: true });
    }).catch(() => {
      if (currentRequestId !== requestId) return;
      // A transient recheck failure must not blank an admitted tree.
      if (!entered()) setAuthState("unavailable");
    });
  };

  createEffect(() => {
    const pathname = location.pathname;
    const search = location.search;
    if (!isProtectedRoute(pathname)) {
      ++requestId;
      setEntered(false);
      setAuthorizedPath(undefined);
      return;
    }

    checkSession(pathname, search);
  });

  const isReady = () =>
    !isProtectedRoute(location.pathname) ||
    entered() ||
    (authState() === "authenticated" &&
      authorizedPath() === `${location.pathname}${location.search}`);

  return (
    <Show
      when={isReady()}
      fallback={
        <Show
          when={authState() === "unavailable"}
          fallback={
            <main class="publicShell">
              <section class="publicCard">
                <LocalBusyIndicator label={t("loginPage.checkingSession")} />
              </section>
            </main>
          }
        >
          <main class="publicShell">
            <section class="publicCard ui-stack-sm" role="alert">
              <p>{t("authGate.sessionUnavailable")}</p>
              <button
                class="btn"
                type="button"
                onClick={() => checkSession(location.pathname, location.search)}
              >
                {t("common.retry")}
              </button>
            </section>
          </main>
        </Show>
      }
    >
      {props.children}
    </Show>
  );
}
