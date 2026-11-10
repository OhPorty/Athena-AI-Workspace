import { useState, type FormEvent } from "react";
import { api, ApiError, type Me } from "./api.ts";
import { AthenaMark } from "./icons.tsx";

export function Login({ setupNeeded, onLogin }: { setupNeeded: boolean; onLogin: (me: Me) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onLogin(await api.login(username, password, code));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't reach the Athena server.");
      setCode("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login">
      <form onSubmit={submit}>
        <span className="hero-mark">
          <AthenaMark />
        </span>
        <h1>Welcome back</h1>
        {setupNeeded ? (
          <p className="setup">
            There's no account yet. On the computer running Athena, run <code>athena account setup</code> to create one, then come back here.
          </p>
        ) : (
          <>
            <label>
              Username
              <input id="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />
            </label>
            <label>
              Password
              <input id="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </label>
            <label>
              Code from your authenticator app
              <input
                id="code"
                className="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                required
              />
            </label>
            {error && <p className="error">{error}</p>}
            <button className="btn primary" type="submit" disabled={busy}>
              {busy ? "Checking…" : "Log in"}
            </button>
          </>
        )}
      </form>
    </main>
  );
}
