import { useEffect, useState } from "react";
import { api, ApiError, type Me } from "./api.ts";
import { Login } from "./Login.tsx";
import { Workspace } from "./Workspace.tsx";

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
  return <Workspace me={me} onLogout={() => api.logout().finally(() => setMe(null))} />;
}
