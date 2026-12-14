import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openPodAccount, TMDT_ISSUER } from "./podRegistration";
import "./accountEntry.css";

export default function AccountEntry({ language = "en", onLogin, mode = "register", disabled = false, loginVisual }) {
  const [open, setOpen] = useState(false);
  const de = language === "de";
  const label = mode === "register" ? (de ? "Registrieren" : "Register") : (de ? "Anmelden" : "Sign in");
  return <>
    <button type="button" className={"ds-account-button ds-account-button--" + mode}
      disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</button>
    {open && createPortal(<AccountDialog de={de} mode={mode} loginVisual={loginVisual} onLogin={onLogin} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function AccountDialog({ de, mode, loginVisual, onLogin, onClose }) {
  const t = (g, e) => de ? g : e;
  const title = useId();
  const dialog = useRef(null);
  const locked = useRef(false);
  const account = useRef(null);
  const [step, setStep] = useState(mode === "login" ? "signin" : "account");
  const [existing, setExisting] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [name, setName] = useState("");
  const [provider, setProvider] = useState(TMDT_ISSUER);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    const first = dialog.current?.querySelector("input:checked, input:not([type=radio]), button[type=submit]");
    first?.focus();
  }, [step]);

  async function submit(event) {
    event.preventDefault();
    event.stopPropagation();
    if (locked.current) return;
    setError("");
    if (step === "account" && !existing && password !== confirm) {
      setError(t("Die Passwörter stimmen nicht überein.", "Your passwords do not match.")); return;
    }
    locked.current = true;
    setBusy(true);
    try {
      if (step === "account") {
        const result = await openPodAccount(email, password, existing);
        setPassword(""); setConfirm("");
        if (result.pods.length) setStep("ready");
        else { account.current = result; setStep("pod"); }
      } else if (step === "pod") {
        await account.current.createPod(name);
        account.current = null;
        setStep("ready");
      } else {
        let issuer = TMDT_ISSUER;
        if (step === "signin") {
          const url = new URL(custom.trim() || provider);
          const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
          if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) {
            throw new Error("issuer");
          }
          issuer = url.href;
        }
        await onLogin(issuer);
      }
    } catch (reason) {
      const status = reason?.status;
      if (step === "pod" && (status === 400 || status === 409))
        setError(t("Dieser Pod-Name ist nicht verfügbar. Wähle einen anderen Namen.", "This Pod name is unavailable. Choose another name."));
      else if (step === "account" && existing && (status === 401 || status === 403))
        setError(t("Prüfe deine E-Mail-Adresse und dein Passwort.", "Check your email address and password."));
      else if (step === "account" && !existing && (status === 409 || status === 400))
        setError(t("Prüfe deine Angaben. Hast du schon ein TMDT-Konto, wähle „Vorhandenes Konto verwenden“.", "Check your details. If you already have a TMDT account, select “Use an existing account”."));
      else if (step === "signin" || step === "ready")
        setError(t("Die Anmeldung konnte nicht gestartet werden. Prüfe den Anbieter und versuche es erneut.", "Sign-in could not start. Check the provider and try again."));
      else setError(t("Der Solid-Anbieter konnte die Anfrage nicht abschließen. Versuche es erneut.", "The Solid provider could not complete the request. Please try again."));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  const heading = step === "signin" ? t("Mit Solid anmelden", "Sign in with Solid")
    : step === "account" ? (existing ? t("Vorhandenes Konto verwenden", "Use an existing account") : t("Solid-Konto erstellen", "Create a Solid account"))
    : step === "pod" ? t("Deinen Pod erstellen", "Create your Pod") : t("Dein Pod ist bereit", "Your Pod is ready");
  return <dialog ref={dialog} aria-labelledby={title} className={"ds-account-dialog" + (step === "signin" ? " ds-account-signin" : "")} lang={de ? "de" : "en"}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!locked.current) onClose(); }}
    onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <header><h2 id={title}>{heading}</h2>
      <button type="button" className="ds-account-close" aria-label={t("Schließen", "Close")} onClick={onClose} disabled={busy}>×</button></header>
    {step === "signin" && loginVisual}
    <form onSubmit={submit}>
      {step === "account" && <>
        <p>{t("Mit deinem Konto bei TMDT Solid kannst du alle fünf Apps nutzen. Dein Pod ist dein persönlicher Datenspeicher.", "Use your TMDT Solid account across all five apps. Your Pod is your personal data storage.")}</p>
        <label>{t("E-Mail-Adresse", "Email address")}<input type="email" autoComplete="username" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)} /></label>
        <label>{t("Passwort", "Password")}<input type="password" autoComplete={existing ? "current-password" : "new-password"} required value={password} onChange={e => setPassword(e.target.value)} /></label>
        {!existing && <label>{t("Passwort wiederholen", "Confirm password")}<input type="password" autoComplete="new-password" required value={confirm} onChange={e => setConfirm(e.target.value)} /></label>}
      </>}
      {step === "pod" && <>
        <p>{t("Wähle den Namen für die Adresse deines Pods. Verwende dafür Kleinbuchstaben, Ziffern oder Bindestriche.", "Choose a name for your Pod address using lowercase letters, numbers or hyphens.")}</p>
        <label>{t("Pod-Name", "Pod name")}<input type="text" autoCapitalize="none" spellCheck={false} required pattern="[a-z0-9]([a-z0-9\-]*[a-z0-9])?" value={name} onChange={e => setName(e.target.value)} /></label>
        {name && <output>{TMDT_ISSUER}/{name}/</output>}
      </>}
      {step === "ready" && <p>{t("Melde dich jetzt mit deinem Solid-Konto an, um in dieser App weiterzumachen.", "Sign in with your Solid account to continue in this app.")}</p>}
      {step === "signin" && <>
        <fieldset className="ds-account-providers"><legend>{t("Solid-Anbieter wählen", "Choose a Solid provider")}</legend>
          {[[TMDT_ISSUER, "TMDT Solid"], ["https://solidcommunity.net", "Solid Community"]].map(([url, label]) =>
            <label key={url}><input type="radio" name="solid-provider" checked={!custom.trim() && provider === url}
              onChange={() => { setProvider(url); setCustom(""); }} /><span><strong>{label}</strong><small>{url}</small></span></label>)}
        </fieldset>
        <details onToggle={event => { if (!event.currentTarget.open) setCustom(""); }}><summary>{t("Anderer Anbieter", "Other provider")}</summary>
          <label>{t("Adresse des Anbieters", "Provider URL")}<input type="url" autoCapitalize="none" placeholder="https://…" value={custom} onChange={e => setCustom(e.target.value)} /></label>
        </details>
      </>}
      {error && <p role="alert" className="ds-account-error">{error}</p>}
      <div className="ds-account-actions">
        {step === "account" && <button type="button" className="ds-account-link" disabled={busy} onClick={() => { setExisting(!existing); setError(""); setPassword(""); setConfirm(""); }}>
          {existing ? t("Neues Konto erstellen", "Create a new account") : t("Vorhandenes Konto verwenden", "Use an existing account")}</button>}
        <button className="ds-account-primary" type="submit" disabled={busy}>
          {busy ? t("Bitte warten…", "Please wait…") : step === "account" ? (existing ? t("Weiter", "Continue") : t("Konto erstellen", "Create account"))
            : step === "pod" ? t("Pod erstellen", "Create Pod") : t("Anmelden", "Sign in")}</button>
      </div>
    </form>
  </dialog>;
}

