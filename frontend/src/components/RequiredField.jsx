import React from "react";
import {useI18n} from "../i18n";
import "./CatalogFormFields.css";

export function RequiredMark() {
  const {t} = useI18n();
  return <span className="catalog-required-mark" title={t("Required field")}>*</span>;
}

export function RequiredHint() {
  const {t} = useI18n();
  return <p className="catalog-required-hint"><RequiredMark/> {t("Required field")}</p>;
}
