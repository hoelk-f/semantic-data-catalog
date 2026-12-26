import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { downloadFieldModel, fieldModelFileName } from "../publicFieldModel";

export default function DatasetModelLink({ dataset, url, actionLabel }) {
  const { t } = useI18n();
  const [status, setStatus] = useState("idle");
  const pending = useRef(null);
  useEffect(() => () => pending.current?.abort(), [url]);
  const name = fieldModelFileName(dataset, url);
  const common = {
    href: url, className: actionLabel ? "detail-download-button" : undefined,
    translate: actionLabel ? undefined : "no",
  };
  if (!name) {
    return <a {...common} target="_blank" rel="noopener noreferrer"
      aria-label={actionLabel ? t("Open") + " " + actionLabel : undefined}>{actionLabel ? "Open" : url}</a>;
  }

  const download = async event => {
    event.preventDefault();
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus("loading");
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const saved = await downloadFieldModel(dataset, url, controller.signal);
      setStatus(saved ? "idle" : "failed");
    } catch { setStatus("failed"); }
    finally {
      clearTimeout(timer);
      pending.current = null;
    }
  };
  const action = status === "failed" ? "Retry download" : "Download";
  return (
    <>
      <a {...common} download={name} onClick={download} aria-label={t(action) + " " + name}
        aria-busy={status === "loading"}>{actionLabel ? t(action) : url}</a>
      {status === "failed" && <span role="alert" className="detail-file-meta">
        {t("The download could not be confirmed. Please try again.")}
      </span>}
    </>
  );
}
