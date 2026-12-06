import { useEffect, useState } from "react";
import { api, ApiError, type Me } from "./api.ts";
import { Login } from "./Login.tsx";
import { Workspace } from "./Workspace.tsx";

declare const __CODE_VERSION__: number;

/** The server is running older code than this page was built against, so some things won't work until it restarts. */
function StaleServer() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then((h: { version?: number }) => setStale(!!h.version && h.version < __CODE_VERSION__))
      .catch(() => undefined);
  }, []);
  if (!stale) return null;
  return (
    <div className="stale-banner" role="status">
      Athena was updated, but the server is still running the old version. Restart it with <code>athena stop</code> then <code>athena serve</code>.
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<Me | null>();
  const [setupNeeded, setSetupNeeded] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api
      .me()
      .then(setMe)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) {
          setSetupNeeded(!!e.body.setupNeeded);
          setMe(null);
        } else setError("Couldn't reach the Athena server.");
      });
  }, []);

  if (error) return <div className="empty"><div><h2>Athena isn't answering</h2><p>{error}</p></div></div>;
  if (me === undefined) return null;
  if (me === null) return <Login setupNeeded={setupNeeded} onLogin={setMe} />;
  return (
    <>
      <StaleServer />
      <Workspace me={me} onLogout={() => api.logout().finally(() => setMe(null))} />
    </>
  );
}
