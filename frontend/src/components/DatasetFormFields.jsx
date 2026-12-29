import React, {useId, useRef, useState} from "react";
import {FontAwesomeIcon} from "@fortawesome/react-fontawesome";
import {faCalendarPlus} from "@fortawesome/free-solid-svg-icons";
import {useI18n} from "../i18n";
import {inferMediaType, isMediaType, resourceName, specificMediaType} from "../datasetMediaType";
import {absoluteIri} from "../profileRdf";
import {datasetThemes} from "../catalogView";
import {isMetadataTheme, multipleThemesEnabled} from "../catalogMetadata";
import AccessRightsSelect from "./AccessRightsSelect";
import ThemeTags from "./ThemeTags";
import {RequiredMark} from "./RequiredField";

// These are requirements of the interactive editor, separate from the RDF profile.
export function useDatasetForm() {
  const {t} = useI18n();
  const bodyRef = useRef(null);
  const themeTagsRef = useRef(null);
  const [error, setError] = useState("");
  const clearError = () => setError("");

  function validate(data, {hasSource, hasModel, hasMembers, sourceUrls = [], modelUrl, mediaTypes = []}) {
    const reject = (name, message) => {
      setError(message);
      const target = bodyRef.current.querySelector(`[name="${name}"], [data-required="${name}"]`);
      target?.focus({preventScroll: true});
      target?.scrollIntoView?.({block: "center"});
      return null;
    };
    const title = data.title?.trim();
    const description = data.description?.trim();
    const theme = data.theme?.trim();
    const themeTags = themeTagsRef.current?.getValues();
    if (!title) return reject("title", "Enter a title.");
    if (!description) return reject("description", "Enter a description.");
    if (themeTags ? !themeTags.length : !theme || isMetadataTheme(theme)) {
      return reject("theme", "Enter at least one theme.");
    }
    if (hasMembers === false) return reject("members", "Select at least one dataset for the series.");
    if (hasSource === false) return reject("source", "Select a data source.");
    if (sourceUrls.some(url => !absoluteIri(url) || !/^https?:/.test(url))) {
      return reject("source", "Enter a valid HTTP or HTTPS download URL.");
    }
    for (const media of mediaTypes) {
      if (media.manual && !isMediaType(media.value.trim()) && !media.unchanged) {
        return reject(media.name, "Enter a media type such as application/json.");
      }
    }
    if (hasModel === false) return reject("model", "Select a semantic model or schema.");
    if (modelUrl && !absoluteIri(modelUrl)) return reject("model", "Enter a valid model or schema IRI.");
    clearError();
    return {
      ...data, title, description,
      ...(themeTags ? {themeTags} : {theme}),
    };
  }

  return {
    themeTagsRef, validate,
    bodyProps: {ref: bodyRef, onInput: clearError, onChange: clearError, onClick: clearError},
    feedback: error && <span className="catalog-form-error" role="alert">{t(error)}</span>,
  };
}

function Field({label, name, icon, type = "text", required = false, placeholder = label, ...props}) {
  const {t} = useI18n();
  const id = useId();
  const textarea = type === "textarea";
  const Control = textarea ? "textarea" : "input";
  return <div className="form-group">
    <label htmlFor={id} className="form-label-compact">{t(label)}{required && <RequiredMark/>}</label>
    <div className="position-relative">
      {type === "date"
        ? <FontAwesomeIcon icon={faCalendarPlus} className="input-icon input-icon-date" aria-hidden="true"/>
        : <i aria-hidden="true" className={`fa-solid ${icon} input-icon input-icon-${type}`}/>}
      <Control className={type === "date" && !props.value ? "form-control catalog-placeholder" : "form-control"}
        id={id} name={name} required={required}
        placeholder={type === "date" ? undefined : t(placeholder)}
        {...(textarea ? {rows: 2} : {type})} style={{paddingLeft: type === "date" ? "42px" : "30px"}} {...props}/>
    </div>
  </div>;
}

export function DatasetFields({value, setValue, series, themeTagsRef, existingDatasets, disabled, showAccess}) {
  const change = ({target: {name, value}}) => setValue(prev => ({...prev, [name]: value}));
  const field = name => ({name, value: value[name] || "", onChange: change, disabled});
  return <>
    <Field {...field("title")} required label={series ? "Series Title" : "Title"} icon={series ? "fa-layer-group" : "fa-heading"}/>
    <Field {...field("description")} required label={series ? "Series Description" : "Description"} icon="fa-align-left" type="textarea"/>
    {multipleThemesEnabled()
      ? <ThemeTags required ref={themeTagsRef} value={value.themeTags ?? datasetThemes(value)}
          onChange={themeTags => setValue(prev => ({...prev, themeTags}))}
          suggestions={existingDatasets.flatMap(datasetThemes)} disabled={disabled}/>
      : <Field {...field("theme")} required label={series ? "Series Theme" : "Theme"} icon="fa-tags"
          placeholder={series ? "Series Theme (IRI)" : "Theme"}/>}
    {showAccess && <AccessRightsSelect value={value.is_public} disabled={disabled}
      onChange={is_public => setValue(prev => ({...prev, is_public}))}/>}
    {(!series || showAccess) && <Field {...field("fieldModelUrl")} label="Explorer field model (optional)"
      icon="fa-link" type="url" placeholder="https://…/public/semantic/v1/fields.ttl"/>}
    <Field {...field("issued")} label="Issued Date" type="date"/>
  </>;
}

// Key manual entries by the File or URL itself. Removing one series member
// must not move its media type onto the next member.
export function useMediaTypes(sources, {dataset, existingDatasets = []} = {}) {
  const [manualTypes, setManualTypes] = useState(new Map());
  return sources.map((source, index) => {
    const reused = sources.length > 1 && typeof source === "string"
      ? existingDatasets.find(item => item.access_url_dataset === source && item.datasetUrl)
      : null;
    // A filename may be less specific than the stored type (e.g. GeoJSON in a .json file).
    const previous = source === dataset?.access_url_dataset?.trim() ? specificMediaType(dataset.file_format) : "";
    const saved = isMediaType(previous.split(";")[0].trim()) || absoluteIri(previous) ? previous : "";
    const detected = inferMediaType(source);
    const manual = !detected && !reused;
    const value = manual ? (manualTypes.get(source) ?? saved) : (reused?.file_format || saved || detected);
    return {
      name: index ? `file_format_${index}` : "file_format",
      source, manual, value,
      fromCatalog: Boolean(reused || (detected && saved && saved !== detected)),
      unchanged: Boolean(saved && value === saved),
      onChange: manual ? event => {
        const next = event.target.value;
        setManualTypes(prev => new Map(prev).set(source, next));
      } : undefined,
    };
  });
}

export function MediaTypeFields({mediaTypes, disabled}) {
  const {t} = useI18n();
  if (!mediaTypes.length) {
    return <div className="catalog-media-type">
      <Field label="Media type" name="file_format" icon="fa-file-code" readOnly value=""
        placeholder="Select a data source first"/>
    </div>;
  }
  return mediaTypes.map(({name, source, manual, value, fromCatalog, onChange}, index) => {
    const label = fromCatalog ? "Media type (existing dataset)" : manual ? "Media type" : "Media type (detected automatically)";
    const suffix = mediaTypes.length > 1 ? ` · ${index + 1}. ${resourceName(source)}` : "";
    return <div key={name} className="catalog-media-type">
      <Field label={t(label) + suffix} name={name} icon="fa-file-code" required={manual}
        readOnly={!manual} value={value} onChange={onChange} disabled={disabled}
        placeholder={manual ? "e.g. application/json" : ""}/>
    </div>;
  });
}

export function RequiredHeading({name, label}) {
  const {t} = useI18n();
  return <h6 className="section-title catalog-required-heading" tabIndex={-1} data-required={name}
    aria-label={t(label) + " (" + t("Required field") + ")"}>
    {t(label)}<RequiredMark/>
  </h6>;
}
