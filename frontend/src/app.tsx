import { Router, useLocation } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { type JSXElement, Suspense } from "solid-js";
import { AppErrorBoundary } from "~/components/AppErrorBoundary";
import { AuthGate } from "~/components/AuthGate";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { t } from "~/lib/i18n";
import { primePortablePreferencesFromLocal } from "~/lib/preferences-store";
import "./app.css";

let clientPreferencesPrimed = false;

const primeClientPreferences = () => {
  if (clientPreferencesPrimed || typeof window === "undefined") {
    return;
  }
  primePortablePreferencesFromLocal();
  clientPreferencesPrimed = true;
};

function AppRoot(props: { children: JSXElement }) {
  const location = useLocation();

  return (
    <AuthGate>
      <AppErrorBoundary pathname={location.pathname}>
        {props.children}
      </AppErrorBoundary>
    </AuthGate>
  );
}

export default function App() {
  primeClientPreferences();

  return (
    <Router root={(props) => <AppRoot>{props.children}</AppRoot>}>
      <Suspense
        fallback={
          <main class="publicShell">
            <section class="publicCard">
              <LocalBusyIndicator label={t("common.loading")} />
            </section>
          </main>
        }
      >
        <FileRoutes />
      </Suspense>
    </Router>
  );
}
