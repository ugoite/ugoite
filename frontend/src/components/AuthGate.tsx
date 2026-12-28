import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "solid-js";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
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
  let requestId = 0;

  onCleanup(() => ++requestId);

  const checkSession = (pathname: string, search: string) => {
    const currentPath = `${pathname}${search}`;
    const currentRequestId = ++requestId;
    setAuthState("checking");
    setAuthorizedPath(undefined);

    void authApi.getSession().then((session) => {
      if (currentRequestId !== requestId) return;
      if (session.authenticated) {
        const pendingLoginPath = consumePendingLoginPath();
        if (pendingLoginPath && pendingLoginPath !== currentPath) {
          navigate(pendingLoginPath, { replace: true });
          return;
        }
        setAuthState("authenticated");
        setAuthorizedPath(currentPath);
        return;
      }
      navigate(buildLoginPath(pathname, search), { replace: true });
    }).catch(() => {
      if (currentRequestId !== requestId) return;
      setAuthState("unavailable");
    });
  };

  createEffect(() => {
    const pathname = location.pathname;
    const search = location.search;
    if (!isProtectedRoute(pathname)) {
      ++requestId;
      setAuthorizedPath(undefined);
      return;
    }

    checkSession(pathname, search);
  });

  const isReady = () =>
    !isProtectedRoute(location.pathname) ||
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
              <section class="publicCard ui-muted">
                {t("loginPage.checkingSession")}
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
