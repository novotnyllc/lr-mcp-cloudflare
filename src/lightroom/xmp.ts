import type { DevelopSettings } from "../types.ts";

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const CRS = "http://ns.adobe.com/camera-raw-settings/1.0/";
const XMP_META = "adobe:ns:meta/";
const XML = "http://www.w3.org/XML/1998/namespace";
const XMLNS = "http://www.w3.org/2000/xmlns/";

const xmlSpace = /^[ \t\r\n]*$/;
const invalidXmlChar = /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const nameStart = "A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\\u{10000}-\\u{EFFFF}";
const namePart = "[" + nameStart + "][" + nameStart + "0-9.\\-\u00B7\u0300-\u036F\u203F-\u2040]*";
const qname = namePart + "(?::" + namePart + ")?";

interface XmlName {
  name: string;
  local: string;
  namespace: string;
}

interface XmlAttribute extends XmlName {
  value: string;
  start: number;
  end: number;
}

interface XmlElement extends XmlName {
  namespaces: ReadonlyMap<string, string>;
  attributes: XmlAttribute[];
  children: XmlElement[];
  text: string[];
  start: number;
  openEnd: number;
  closeStart: number;
  end: number;
}

interface XmpPacket {
  xml: string;
  rdf: XmlElement;
  descriptions: XmlElement[];
}

function invalid(reason: string): never {
  throw new Error("Invalid XMP packet: " + reason);
}

function decodeReferences(text: string): string {
  // XML's five predefined escapes and numeric character references need no DTD.
  return text.replace(/&(?:#x[0-9a-f]+;|#[0-9]+;|amp;|lt;|gt;|apos;|quot;)?/gi, (reference) => {
    switch (reference) {
      case "&amp;": return "&";
      case "&lt;": return "<";
      case "&gt;": return ">";
      case "&apos;": return "'";
      case "&quot;": return '"';
    }
    if (!/^&#(?:x[0-9a-fA-F]+|[0-9]+);$/.test(reference)) {
      invalid("only predefined XML escapes and character references are allowed");
    }
    const hex = reference[2] === "x";
    const codePoint = Number.parseInt(reference.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    if (codePoint > 0x10ffff) invalid("invalid XML character reference");
    const decoded = String.fromCodePoint(codePoint);
    if (invalidXmlChar.test(decoded)) invalid("invalid XML character reference");
    return decoded;
  });
}

function expandedName(
  name: string,
  namespaces: ReadonlyMap<string, string>,
  attribute = false,
): XmlName {
  if (attribute && name === "xmlns") return { name, local: "", namespace: XMLNS };
  const colon = name.indexOf(":");
  if (colon < 0) return { name, local: name, namespace: attribute ? "" : namespaces.get("") ?? "" };
  const prefix = name.slice(0, colon);
  const namespace = attribute && prefix === "xmlns" ? XMLNS : namespaces.get(prefix);
  if (!namespace) invalid("undeclared XML namespace prefix");
  return { name, local: name.slice(colon + 1), namespace };
}

function isName(node: XmlName, namespace: string, name: string): boolean {
  return node.namespace === namespace && node.local === name;
}

function isRdf(node: XmlName, name: string): boolean {
  return isName(node, RDF, name);
}

function scanXmp(input: string): XmpPacket {
  const xml = input.trim();
  if (!xml) invalid("a complete XMP/RDF document is required");
  if (invalidXmlChar.test(xml)) invalid("invalid XML character");

  const tagName = new RegExp(qname, "uy");
  const attributePattern = new RegExp("(" + qname + ")" + "[ \\t\\r\\n]*=[ \\t\\r\\n]*(?:\"([^\"]*)\"|'([^']*)')", "uy");
  const whitespace = /[ \t\r\n]*/y;
  const stack: XmlElement[] = [];
  const rootNamespaces = new Map([["xml", XML]]);
  let root: XmlElement | undefined;
  let offset = 0;

  function match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = offset;
    const result = pattern.exec(xml);
    if (result) offset = pattern.lastIndex;
    return result;
  }

  while (offset < xml.length) {
    const start = offset;
    const parent = stack.at(-1);
    if (xml[offset] !== "<") {
      const end = xml.indexOf("<", offset);
      offset = end < 0 ? xml.length : end;
      const text = xml.slice(start, offset);
      if (parent) {
        if (text.includes("]]>")) invalid("unexpected CDATA terminator");
        parent.text.push(decodeReferences(text));
      } else if (!xmlSpace.test(text)) {
        invalid("unexpected text outside the document element");
      }
      continue;
    }

    if (xml.startsWith("<!--", offset)) {
      const end = xml.indexOf("-->", offset + 4);
      const comment = xml.slice(offset + 4, end);
      if (end < 0 || comment.includes("--") || comment.endsWith("-")) invalid("malformed XML comment");
      offset = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", offset)) {
      const end = xml.indexOf("]]>", offset + 9);
      if (!parent || end < 0) invalid("malformed CDATA section");
      parent.text.push(xml.slice(offset + 9, end));
      offset = end + 3;
      continue;
    }
    if (xml.startsWith("<!", offset)) {
      invalid("DTD, entity declarations, and other XML declarations are forbidden");
    }
    if (xml.startsWith("<?", offset)) {
      const end = xml.indexOf("?>", offset + 2);
      if (end < 0) invalid("unclosed XML processing instruction");
      const instruction = xml.slice(offset + 2, end);
      const declaration = /^xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(['"])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(['"])[Uu][Tt][Ff]-8\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(['"])(?:yes|no)\3)?[ \t\r\n]*$/;
      if (!(start === 0 && declaration.test(instruction)) &&
          !(parent === undefined && /^xpacket[ \t\r\n]+/.test(instruction))) {
        invalid("unsupported XML processing instruction");
      }
      offset = end + 2;
      continue;
    }

    if (xml.startsWith("</", offset)) {
      offset += 2;
      const name = match(tagName)?.[0];
      match(whitespace);
      if (!parent || name !== parent.name || xml[offset] !== ">") {
        invalid("mismatched or malformed closing tag");
      }
      parent.closeStart = start;
      parent.end = ++offset;
      stack.pop();
      continue;
    }

    offset++;
    const name = match(tagName)?.[0];
    if (!name) invalid("malformed XML element name");
    const rawAttributes = new Map<string, { value: string; start: number; end: number }>();
    const inherited = parent?.namespaces ?? rootNamespaces;
    let namespaces: Map<string, string> | undefined;
    while (true) {
      const attributeStart = offset;
      match(whitespace);
      if (xml[offset] === ">" || xml.startsWith("/>", offset)) break;
      const attribute = offset > attributeStart ? match(attributePattern) : null;
      if (!attribute) invalid("malformed or unclosed XML attribute");
      const [, qualified, doubleQuoted, singleQuoted] = attribute;
      const literal = doubleQuoted ?? singleQuoted;
      if (literal.includes("<") || rawAttributes.has(qualified)) invalid("invalid or duplicate XML attribute");
      const value = decodeReferences(literal.replace(/\r\n|[\r\n\t]/g, " "));
      rawAttributes.set(qualified, { value, start: attributeStart, end: offset });
      if (qualified === "xmlns" || qualified.startsWith("xmlns:")) {
        const prefix = qualified === "xmlns" ? "" : qualified.slice(6);
        if (prefix === "xmlns" || value === XMLNS ||
            (prefix === "xml") !== (value === XML) || (prefix && !value)) {
          invalid("invalid XML namespace declaration");
        }
        namespaces ??= new Map(inherited);
        namespaces.set(prefix, value);
        if (namespaces.size > 64) invalid("too many XML namespace declarations");
      }
    }
    const scope = namespaces ?? inherited;
    const expanded = expandedName(name, scope);
    const seen = new Set<string>();
    const attributes: XmlAttribute[] = [];
    for (const [qualified, attribute] of rawAttributes) {
      const attributeName = expandedName(qualified, scope, true);
      const key = attributeName.namespace + "\0" + attributeName.local;
      if (seen.has(key)) invalid("duplicate XML attribute");
      seen.add(key);
      attributes.push({ ...attributeName, ...attribute });
    }

    const selfClosing = xml[offset] === "/";
    const openEnd = offset;
    offset += selfClosing ? 2 : 1;
    const element: XmlElement = {
      ...expanded, namespaces: scope, attributes, children: [], text: [],
      start, openEnd, closeStart: openEnd, end: offset,
    };
    if (parent) parent.children.push(element);
    else if (root) invalid("multiple document elements");
    else root = element;
    if (!selfClosing) {
      if (stack.length >= 128) invalid("XML nesting exceeds 128 levels");
      stack.push(element);
    }
  }

  if (!root || stack.length) invalid("unclosed or missing document element");
  let rdf = root;
  if (isName(root, XMP_META, "xmpmeta") &&
      root.children.length === 1 && root.text.every((text) => xmlSpace.test(text))) {
    [rdf] = root.children;
  }
  if (!isRdf(rdf, "RDF") || !rdf.text.every((text) => xmlSpace.test(text))) {
    invalid("a complete XMP/RDF document is required");
  }
  const descriptions = rdf.children.filter((child) => isRdf(child, "Description"));
  if (!descriptions.length) invalid("an RDF Description is required");
  if (descriptions.some((description) => description.text.some((text) => !xmlSpace.test(text)))) {
    invalid("RDF Description content must use property elements");
  }
  if (!descriptions.some(hasCrsNamespace)) invalid("the Adobe Camera Raw namespace is required");
  return { xml, rdf, descriptions };
}

function hasCrsNamespace(element: XmlElement): boolean {
  return Array.from(element.namespaces.values()).includes(CRS) || element.children.some(hasCrsNamespace);
}

export function validateXmpPacket(xml: string): string {
  return scanXmp(xml).xml;
}

const summaryKeys = new Set([
  "CameraProfile", "Look", "LookName", "WhiteBalance", "Temperature", "Tint",
  "Exposure2012", "Contrast2012", "Highlights2012", "Shadows2012", "Whites2012", "Blacks2012",
  "Texture", "Clarity2012", "Dehaze", "Vibrance", "Saturation", "ParametricShadows",
  "ParametricDarks", "ParametricLights", "ParametricHighlights", "SharpenDetail", "Sharpness",
  "LuminanceSmoothing", "ColorNoiseReduction", "PostCropVignetteAmount", "GrainAmount",
  "HasCrop", "CropAngle", "Version", "ProcessVersion", "HasSettings",
]);

const localKeys = new Set([
  "MaskGroupBasedCorrections", "RetouchAreas", "RetouchInfo", "RedEyeInfo",
  "CircularGradientBasedCorrections", "GradientBasedCorrections", "PaintBasedCorrections",
  "DepthBasedCorrections",
]);

function geometryKey(key: string): boolean {
  return /^(?:HasCrop$|Crop|Perspective|Upright|Transform)/.test(key);
}

function groupFor(key: string): string | undefined {
  if (/^(?:WhiteBalance$|Temperature$|Tint$|IncrementalTemperature$|IncrementalTint$)/.test(key)) return "whiteBalance";
  if (/^(?:Exposure|Contrast|Highlights|Shadows|Whites|Blacks|Brightness|Recovery|FillLight|ToneCurve|Parametric|AutoTone)/.test(key)) return "tone";
  if (/^(?:Texture|Clarity|Dehaze)/.test(key)) return "presence";
  if (/^(?:Vibrance|Saturation|HueAdjustment|SaturationAdjustment|LuminanceAdjustment|ColorGrade|SplitToning|Calibration|ShadowTint|(?:Red|Green|Blue)(?:Hue|Saturation)|GrayMixer|ConvertToGrayscale|CameraProfile|Look|ColorMixer|PointColors)/.test(key)) return "color";
  if (/^(?:Sharpness$|Sharpen|LuminanceSmoothing|LuminanceNoise|ColorNoise|NoiseReduction)/.test(key)) return "detail";
  if (/^(?:PostCropVignette|Vignette|Grain)/.test(key)) return "effects";
  if (geometryKey(key) || /^(?:Lens|AutoLateralCA|ChromaticAberration|Defringe|RemoveChromaticAberration|Distortion)/.test(key)) {
    return "opticsAndGeometry";
  }
  return undefined;
}

type Scalar = string | number | boolean | null;

function scalar(key: string, value: string): Scalar {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (key === "Version" || key === "ProcessVersion" || /Name$/.test(key) ||
      key === "Look" || key === "CameraProfile" || key === "WhiteBalance") return trimmed;
  if (/^(?:true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === "true";
  if (key.startsWith("Has") && /^[01]$/.test(trimmed)) return trimmed === "1";
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const number = Number(trimmed);
    if (Number.isFinite(number)) return number;
  }
  return trimmed;
}

function propertyValue(element: XmlElement, key = element.local): unknown {
  if (element.children.length === 1) {
    const [child] = element.children;
    if (child.namespace === RDF && /^(?:Seq|Bag|Alt)$/.test(child.local)) {
      return child.children.filter((item) => isRdf(item, "li")).map((item) => propertyValue(item, key));
    }
    if (isRdf(child, "Description")) return propertyValue(child, key);
  }
  const preferredValue = element.children.find((child) => isRdf(child, "value"));
  if (preferredValue) return propertyValue(preferredValue, key);
  const fields: [string, unknown][] = element.attributes
    .filter((attribute) => attribute.namespace === CRS)
    .map((attribute) => [attribute.local, scalar(attribute.local, attribute.value)]);
  for (const child of element.children) {
    if (child.namespace === CRS) fields.push([child.local, propertyValue(child)]);
  }
  if (fields.length) return Object.fromEntries(fields);
  const resource = element.attributes.find((attribute) => isRdf(attribute, "resource"));
  return scalar(key, resource?.value ?? element.text.join(""));
}

function lookName(look: XmlElement): string | undefined {
  const pending = [look];
  while (pending.length) {
    const node = pending.pop()!;
    const attribute = node.attributes.find((a) => isName(a, CRS, "Name") || isName(a, CRS, "LookName"));
    if (attribute?.value.trim()) return attribute.value.trim();
    if (isName(node, CRS, "Name") || isName(node, CRS, "LookName")) {
      const alternative = node.children.find((child) => isRdf(child, "Alt"));
      const defaultName = alternative?.children.find((child) =>
        isRdf(child, "li") && child.attributes.some((a) => isName(a, XML, "lang") && a.value === "x-default"));
      const value = defaultName ? propertyValue(defaultName, node.local) : propertyValue(node);
      const entries = Array.isArray(value) ? value : [value];
      const name = entries.find((entry): entry is string => typeof entry === "string" && Boolean(entry));
      if (name) return name;
    }
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  const direct = propertyValue(look);
  return typeof direct === "string" ? direct : undefined;
}

function isScalar(value: unknown): value is Scalar {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function parseDevelopXmp(xml: string, mode: "summary" | "full" = "summary"): DevelopSettings {
  const packet = scanXmp(xml);
  const properties = new Map<string, unknown>();
  let nestedLookName: string | undefined;
  for (const description of packet.descriptions) {
    for (const attribute of description.attributes) {
      if (attribute.namespace === CRS) properties.set(attribute.local, scalar(attribute.local, attribute.value));
    }
    for (const child of description.children) {
      if (child.namespace === CRS) {
        if (child.local === "Look") nestedLookName ??= lookName(child);
        if (mode === "full" || summaryKeys.has(child.local) || localKeys.has(child.local) || geometryKey(child.local)) {
          properties.set(child.local, propertyValue(child));
        }
      }
    }
  }
  const name = properties.get("LookName") ?? nestedLookName ?? properties.get("Look");
  if (typeof name === "string") {
    properties.set("LookName", name);
    if (mode === "summary" || !properties.has("Look")) properties.set("Look", name);
  }

  const explicitCrop = properties.get("HasCrop");
  const cropDefaults = { CropLeft: 0, CropTop: 0, CropRight: 1, CropBottom: 1, CropAngle: 0, CropWidth: 0, CropHeight: 0 };
  const hasCrop = typeof explicitCrop === "boolean" ? explicitCrop : Object.entries(cropDefaults).some(([key, original]) => {
    const value = properties.get(key);
    return typeof value === "number" && value !== original;
  });
  const summary: DevelopSettings["summary"] = {};
  const groups: NonNullable<DevelopSettings["groups"]> = {
    whiteBalance: {}, tone: {}, presence: {}, color: {}, detail: {}, effects: {}, opticsAndGeometry: {}, masksAndLocal: {},
  };
  const counts: Record<string, number> = {};
  let localCount = 0;
  for (const [key, value] of properties) {
    if (summaryKeys.has(key) && isScalar(value)) summary[key] = value;
    if (localKeys.has(key)) {
      const items = Array.isArray(value) ? value : value ? [value] : [];
      counts[key] = items.length;
      localCount += items.length;
      if (mode === "full") groups.masksAndLocal[key] = { count: items.length, items };
    } else if (mode === "full") {
      const group = groupFor(key);
      if (group) groups[group][key] = value;
      if (key === "Dehaze") groups.effects[key] = value;
    }
  }
  if (typeof name === "string") summary.Look = name;
  const settings: DevelopSettings = { summary, hasCrop, hasLocalAdjustments: localCount > 0 };
  if (mode === "full") {
    groups.masksAndLocal.count = localCount;
    groups.masksAndLocal.counts = counts;
    settings.groups = groups;
    settings.rawXml = packet.xml;
  }
  return settings;
}

interface Edit {
  start: number;
  end: number;
  replacement: string;
}

function deletions(element: XmlElement, edits: Edit[]): void {
  for (const attribute of element.attributes) {
    if (attribute.namespace === CRS && (geometryKey(attribute.local) || localKeys.has(attribute.local))) {
      edits.push({ start: attribute.start, end: attribute.end, replacement: "" });
    }
  }
  for (const child of element.children) {
    if (child.namespace === CRS && (geometryKey(child.local) || localKeys.has(child.local))) {
      edits.push({ start: child.start, end: child.end, replacement: "" });
    } else {
      deletions(child, edits);
    }
  }
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")
    .replaceAll("\r", "&#13;").replaceAll("\n", "&#10;").replaceAll("\t", "&#9;");
}

function serializeGeometryChild(
  child: XmlElement,
  xml: string,
  parentNamespaces: ReadonlyMap<string, string>,
): string {
  const inherited = new Map(child.namespaces);
  for (const attribute of child.attributes) {
    if (attribute.namespace === XMLNS) inherited.delete(attribute.local);
  }
  // An undeclared default namespace at the target means no namespace.
  if (!child.namespaces.has("")) inherited.set("", "");
  let declarations = "";
  for (const [prefix, namespace] of inherited) {
    if ((parentNamespaces.get(prefix) ?? "") !== namespace) {
      const name = prefix ? "xmlns:" + prefix : "xmlns";
      declarations += " " + name + '="' + escapeAttribute(namespace) + '"';
    }
  }
  return xml.slice(child.start, child.openEnd) + declarations + xml.slice(child.openEnd, child.end);
}

export function stripGeometryForCopy(sourceXml: string, targetXml?: string | null): string {
  const source = scanXmp(sourceXml);
  const target = targetXml?.trim() ? scanXmp(targetXml) : undefined;
  const destination = source.descriptions.find((description) => {
    return description.attributes.some((attribute) => attribute.namespace === CRS) ||
      description.children.some((child) => child.namespace === CRS);
  }) ?? source.descriptions[0];
  const edits: Edit[] = [];
  deletions(source.rdf, edits);

  // RDF permits the target's settings to be split across descriptions.
  const attributes = new Map<string, string>();
  const children = new Map<string, XmlElement>();
  for (const description of target?.descriptions ?? []) {
    for (const attribute of description.attributes) {
      if (attribute.namespace === CRS && geometryKey(attribute.local)) attributes.set(attribute.local, attribute.value);
    }
    for (const child of description.children) {
      if (child.namespace === CRS && geometryKey(child.local)) children.set(child.local, child);
    }
  }
  if (!attributes.has("HasCrop") && !children.has("HasCrop") &&
      ![...attributes.keys(), ...children.keys()].some((key) => key.startsWith("Crop"))) {
    attributes.set("HasCrop", "False");
  }

  const namespaces = new Map(destination.namespaces);
  let prefix = Array.from(namespaces).find(([key, value]) => key && value === CRS)?.[0];
  let addedAttributes = "";
  if (!prefix && attributes.size) {
    prefix = "crs";
    while (namespaces.has(prefix)) prefix += "_";
    namespaces.set(prefix, CRS);
    addedAttributes = " xmlns:" + prefix + '="' + CRS + '"';
  }
  for (const [key, value] of attributes) {
    addedAttributes += " " + prefix + ":" + key + '="' + escapeAttribute(value) + '"';
  }
  const addedChildren = target
    ? Array.from(children.values(), (child) => serializeGeometryChild(child, target.xml, namespaces)).join("")
    : "";

  if (source.xml[destination.openEnd] === "/" && addedChildren) {
    edits.push({
      start: destination.openEnd,
      end: destination.end,
      replacement: addedAttributes + ">" + addedChildren + "</" + destination.name + ">",
    });
  } else {
    edits.push({ start: destination.openEnd, end: destination.openEnd, replacement: addedAttributes });
    if (addedChildren) edits.push({ start: destination.closeStart, end: destination.closeStart, replacement: addedChildren });
  }

  edits.sort((left, right) => left.start - right.start);
  let result = "";
  let offset = 0;
  for (const edit of edits) {
    result += source.xml.slice(offset, edit.start) + edit.replacement;
    offset = edit.end;
  }
  return validateXmpPacket(result + source.xml.slice(offset));
}
