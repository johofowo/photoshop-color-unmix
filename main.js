const { entrypoints } = require("uxp");
const { app, core, imaging, constants, action } = require("photoshop");
const { unmixFromTargetRGB, shadowColorRGB, scaleTargetRGB } = require("./pixel-core.js");

function $(id) {
  return document.getElementById(id);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function clamp8(v) {
  return clamp(Math.round(v), 0, 255);
}

// Messages written for the user. Anything else reaching the panel came from Photoshop or a
// bug, and gets explained first. Text is compared because errors can be rebuilt on the way
// out of executeAsModal.
const ownMessages = new Set();
let userCancelled = false;

function userError(message) {
  ownMessages.add(message);
  return new Error(message);
}

function explainError(error, action) {
  const message = stripErrorPrefix(error?.message || error);
  if (ownMessages.has(message)) return message;
  if (error?.number === 9 || /modal (state|command)/i.test(message)) {
    return "Photoshop is busy, which blocked " + action +
      ". Close any open dialog, finish any text edit, crop or transform, wait for other plugins, then try again." +
      " Original error: " + message;
  }
  return "Something unexpected went wrong while " + action +
    ". Try again. If it keeps happening, save your work and restart Photoshop." +
    " The reason below may be misleading. Original error: " + message;
}

// Photoshop raises ordinary-looking errors after the user cancels, so record the real cause.
function runModal(task, options) {
  return core.executeAsModal(async (context) => {
    try {
      return await task(context);
    } catch (error) {
      if (context.isCancelled) userCancelled = true;
      throw error;
    }
  }, options);
}

function setStatus(msg) {
  const el = $("status");
  if (el) el.textContent = msg;
}

function normalizeHex(hex) {
  let s = String(hex || "").trim();
  if (!s.startsWith("#")) s = `#${s}`;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) {
    throw userError("The target color must be 3 or 6 hex digits, such as #FFF or #FFFFFF.");
  }
  return s.toUpperCase();
}

function tryParseCompleteHex(hex) {
  try {
    const h = normalizeHex(hex);
    return {
      r: parseInt(h.slice(1, 3), 16),
      g: parseInt(h.slice(3, 5), 16),
      b: parseInt(h.slice(5, 7), 16),
      hex: h
    };
  } catch (err) {
    return null;
  }
}

function rgbToHex(r, g, b) {
  const rr = clamp8(r).toString(16).padStart(2, "0");
  const gg = clamp8(g).toString(16).padStart(2, "0");
  const bb = clamp8(b).toString(16).padStart(2, "0");
  return `#${rr}${gg}${bb}`.toUpperCase();
}

function getDocModeName(mode) {
  const DM = constants.DocumentMode;
  if (mode === DM.RGB) return "RGB";
  if (mode === DM.CMYK) return "CMYK";
  if (mode === DM.GRAYSCALE) return "Grayscale";
  if (mode === DM.LAB) return "Lab";
  if (mode === DM.INDEXEDCOLOR) return "Indexed Color";
  if (mode === DM.BITMAP) return "Bitmap";
  if (mode === DM.DUOTONE) return "Duotone";
  if (mode === DM.MULTICHANNEL) return "Multichannel";
  return String(mode);
}

function isSupportedDocMode(mode) {
  return mode === constants.DocumentMode.RGB;
}

function getDocBits(doc) {
  const BPC = constants.BitsPerChannelType;
  if (doc.bitsPerChannel === BPC.ONE) return 1;
  if (doc.bitsPerChannel === BPC.EIGHT) return 8;
  if (doc.bitsPerChannel === BPC.SIXTEEN) return 16;
  if (doc.bitsPerChannel === BPC.THIRTYTWO) return 32;
  return null;
}

function getBitDepthName(doc) {
  const bits = getDocBits(doc);
  return bits ? bits + "-bit" : "Unknown bit depth (" + String(doc.bitsPerChannel) + ")";
}

function isSupportedBitDepth(doc) {
  const bits = getDocBits(doc);
  return bits === 8 || bits === 16;
}

function requireSupportedBitDepth(doc) {
  if (isSupportedBitDepth(doc)) return;
  throw userError("Color Unmix cannot process this document's bit depth: " + getBitDepthName(doc) +
    ". On a copy of the document, choose Image > Mode > 8 Bits/Channel, then run it again." +
    " Work on a copy because converting loses precision.");
}

function stripErrorPrefix(message) {
  return String(message).replace(/^(?:Error:\s*)+/, "");
}

// Photoshop's own reason can name an unrelated feature, so say which step really failed.
async function photoshopStep(step, doc, call) {
  const depthName = getBitDepthName(doc);
  try {
    return await call();
  } catch (error) {
    console.error(error);
    const original = stripErrorPrefix(error?.message || error);
    if (original.includes("No pixels in the requested area")) {
      throw userError("This layer is empty. Select a layer that contains image pixels. Original error: " + original);
    }
    throw userError("Photoshop failed while " + step + " (" + depthName + " document). " +
      (depthName === "16-bit"
        ? "If it happens again, try a copy of the document set to Image > Mode > 8 Bits/Channel."
        : "Save your work, restart Photoshop, and try again.") +
      " The reason Photoshop gives may be misleading. Original error: " + original);
  }
}

function getModeFix(doc) {
  const first = doc.mode === constants.DocumentMode.BITMAP ? "Grayscale, then Image > Mode > " : "";
  return "On a copy of the document, choose Image > Mode > " + first + "RGB Color.";
}

function requireRGBDocument(doc, feature) {
  if (isSupportedDocMode(doc.mode)) return;
  throw userError(feature + " needs an RGB document. This one is " + getDocModeName(doc.mode) + ". " + getModeFix(doc));
}

// Says why a layer cannot be used and how to fix it, or returns "" when it can.
function getLayerProblem(layer, needsFullUnlock = false) {
  const name = "\"" + layer.name + "\"";
  if (layer.isBackgroundLayer) {
    return name + " is a locked Background layer. Click its lock icon in the Layers panel to turn it into a normal layer.";
  }
  if (layer.kind === constants.LayerKind.GROUP) return name + " is a group. Select a pixel layer inside it instead.";
  if (layer.kind !== constants.LayerKind.NORMAL) {
    return name + " is not a pixel layer. Select a pixel layer. For text, a shape or a smart object," +
      " duplicate it and choose Layer > Rasterize > Layer.";
  }
  if (layer.allLocked || (needsFullUnlock && layer.locked)) {
    return name + " is locked. Turn off its locks at the top of the Layers panel.";
  }
  return "";
}

function requireUsableLayer(layer, needsFullUnlock) {
  const problem = getLayerProblem(layer, needsFullUnlock);
  if (problem) throw userError(problem);
}

function isSupportedLayer(layer) {
  return !!layer &&
    !layer.isBackgroundLayer &&
    layer.kind === constants.LayerKind.NORMAL &&
    !layer.allLocked;
}

function syncToleranceInputs(from, commit = true) {
  if (from === "range") {
    const pct = Math.round(Number($("toleranceRange").value) * 10) / 10;
    $("tolerancePct").value = String(pct);
  } else {
    const v = clamp(Number($("tolerancePct").value || 0), 0, 100);
    if (commit) $("tolerancePct").value = String(v);
    $("toleranceRange").value = String(v);
  }
  updateRangeMeta();
}

function syncRGBFromHex(forceNormalize = false) {
  const parsed = tryParseCompleteHex($("hexInput").value);
  if (!parsed) {
    if (forceNormalize) {
      throw userError("The target color must be 3 or 6 hex digits, such as #FFF or #FFFFFF.");
    }
    return false;
  }

  $("rInput").value = String(parsed.r);
  $("gInput").value = String(parsed.g);
  $("bInput").value = String(parsed.b);
  if (forceNormalize) {
    $("hexInput").value = parsed.hex;
  }
  return true;
}

function syncHexFromRGB(commit = true) {
  const r = clamp(Number($("rInput").value || 0), 0, 255);
  const g = clamp(Number($("gInput").value || 0), 0, 255);
  const b = clamp(Number($("bInput").value || 0), 0, 255);
  if (commit) {
    $("rInput").value = String(clamp8(r));
    $("gInput").value = String(clamp8(g));
    $("bInput").value = String(clamp8(b));
  }
  $("hexInput").value = rgbToHex(r, g, b);
}

function getRGBTargetFromUI(strict = false) {
  if (strict) syncRGBFromHex(true);
  return {
    r: clamp8(Number($("rInput").value || 0)),
    g: clamp8(Number($("gInput").value || 0)),
    b: clamp8(Number($("bInput").value || 0))
  };
}

function updateMiniSwatch() {
  const swatch = $("miniSwatch");
  try {
    const parsed = tryParseCompleteHex($("hexInput").value);
    const t = parsed || getRGBTargetFromUI(false);
    swatch.style.background = `rgb(${t.r}, ${t.g}, ${t.b})`;
  } catch (err) {
    swatch.style.background = "#808080";
  }
  updateTargetMeta();
}

function updateTargetMeta() {
  const meta = $("targetMeta");
  if (!meta) return;
  const parsed = tryParseCompleteHex($("hexInput").value);
  if (parsed) {
    meta.textContent = `RGB ${parsed.hex}`;
  } else {
    const t = getRGBTargetFromUI(false);
    meta.textContent = `RGB ${rgbToHex(t.r, t.g, t.b)}`;
  }
}

function updateRangeMeta() {
  const pct = clamp(Number($("tolerancePct").value || 0), 0, 100);
  $("rangeMeta").textContent = `${pct}%`;
}

function getUIOptions() {
  const tolerancePct = clamp(Number($("tolerancePct").value || 0), 0, 100);
  const target = getRGBTargetFromUI(true);
  return {
    tolerancePct,
    targetRGB: { r: target.r, g: target.g, b: target.b },
    targetLabel: rgbToHex(target.r, target.g, target.b)
  };
}

function applyForegroundColorToUI() {
  const fg = app.foregroundColor;
  if (!fg) {
    throw userError("Photoshop did not report a foreground color. Pick one in the Tools panel, or type the target color here.");
  }
  const r = clamp8(fg.rgb.red);
  const g = clamp8(fg.rgb.green);
  const b = clamp8(fg.rgb.blue);
  $("rInput").value = String(r);
  $("gInput").value = String(g);
  $("bInput").value = String(b);
  $("hexInput").value = rgbToHex(r, g, b);
  updateMiniSwatch();
}

function showDocAlert(visible) {
  $("docAlert").style.display = visible ? "block" : "none";
}

function refreshDocInfo() {
  const info = $("docInfo");
  const meta = $("docMeta");
  const runBtn = $("runBtn");

  try {
    const doc = app.activeDocument;
    if (!doc) {
      info.textContent = "No document is open.";
      meta.textContent = "No document";
      showDocAlert(false);
      runBtn.disabled = true;
      return;
    }

    const modeName = getDocModeName(doc.mode);
    const depthName = getBitDepthName(doc);
    const layers = doc.activeLayers;
    let layerText = "No layer selected";
    let layerProblem = "";
    let ok = false;

    if (layers && layers.length === 1) {
      const layer = layers[0];
      layerText = layer.name;
      layerProblem = getLayerProblem(layer);
      ok = isSupportedLayer(layer) && isSupportedDocMode(doc.mode);
    } else if (layers && layers.length > 1) {
      layerText = "Select exactly one layer";
    }

    let supportText = "Supported document mode.";
    if (!isSupportedDocMode(doc.mode)) supportText = "Only RGB documents are supported. " + getModeFix(doc);
    else if (!isSupportedBitDepth(doc)) supportText = "This bit depth is not supported. On a copy, choose Image > Mode > 8 Bits/Channel.";
    else if (getDocBits(doc) === 16) supportText = "16-bit support is experimental.";

    info.textContent = `Mode: ${modeName}\nBit depth: ${depthName}\nLayer: ${layerText}\n${supportText}` +
      (layerProblem ? `\n${layerProblem}` : "");
    meta.textContent = `${modeName} ${depthName} | ${layerText}`;
    // A finished Product + Shadow group is a valid selection for Shadow Color.
    showDocAlert(!isSupportedDocMode(doc.mode) || !isSupportedBitDepth(doc) || (!ok && !selectedOutput(doc)));
    runBtn.disabled = busy || !ok;
  } catch (err) {
    info.textContent = `Could not read the document's details. Click Refresh to try again. Original error: ${err?.message || err}`;
    meta.textContent = "Inspect error";
    showDocAlert(true);
    runBtn.disabled = true;
  }
}

const GROUP_NAME = "Product + Shadow";
const ORIGINALS_NAME = "Original layers [Color Unmix 2.0]";
const BASELINE_NAME = "Shadow source [Color Unmix 2.0]";
const EMPTY_BASELINE_NAME = "Empty shadow source [Color Unmix 2.0]";
const SHADOW_PREFIX = "Shadow color ";
const SHADOW_NAME = /^Shadow color (100|[1-9]?\d)% \[Color Unmix 2\.0\]$/;
const PRODUCT_PREFIX = "Product — ";
const PRODUCT_COMMAND = "Create Product + Shadow";
const COLOR_COMMAND = "Apply Shadow Color";
const ARRANGEMENT_ERROR = "Photoshop did not place the new layers as expected, so the group was not kept." +
  " If the layer stack looks changed, use Undo. Then try again, ideally on a copy with only the photo and cutout layers.";

let roles = { source: null, cutout: null };
let shadowColorPct = 100;
let selectedOutputKey = "";
let previewController = null;
let notificationRegistration;
let refreshTimer;
let panelVisible = false;
let busy = false;

function checkCancelled(context) {
  if (context.isCancelled) throw userError("Cancelled.");
}

async function withHistory(context, doc, name, task) {
  checkCancelled(context);
  const control = context.hostControl;
  const suspension = await control.suspendHistory({ documentID: doc.id, name });
  try {
    checkCancelled(context);
    const result = await task();
    checkCancelled(context);
    await control.resumeHistory(suspension, true);
    return result;
  } catch (error) {
    try {
      await control.resumeHistory(suspension, false);
    } catch (rollbackError) {
      // Throw out of the modal callback so Photoshop also rolls back pending suspension.
      console.error("Color Unmix explicit history rollback failed", rollbackError);
    }
    throw error;
  }
}

function requireDocument(documentID) {
  const doc = app.activeDocument;
  if (!doc) throw userError("No document is open. Open an image in Photoshop first.");
  if (documentID !== undefined && doc.id !== documentID) {
    throw userError("The active document changed. Select the intended document and try again.");
  }
  return doc;
}

function requireSingleLayer(doc, layerID) {
  const layers = doc.activeLayers;
  if (!layers || layers.length !== 1) throw userError("Select exactly one layer in the Layers panel.");
  const layer = layers[0];
  if (layerID !== undefined && layer.id !== layerID) {
    throw userError("The selected layer changed. Try again with the intended layer selected.");
  }
  return layer;
}

function requireProductDocument(doc) {
  if (!doc) throw userError("No document is open. Open an image in Photoshop first.");
  requireRGBDocument(doc, "Product + Shadow");
  if (doc.bitsPerChannel !== constants.BitsPerChannelType.EIGHT) {
    throw userError("Product + Shadow needs an 8-bit document. This one is " + getBitDepthName(doc) +
      ". On a copy of the document, choose Image > Mode > 8 Bits/Channel. Work on a copy because converting loses precision.");
  }
}

function indexOfLayer(layers, id) {
  for (let i = 0; i < layers.length; i++) {
    if (layers[i].id === id) return i;
  }
  return -1;
}

function isOriginalsGroup(layer) {
  return layer && layer.kind === constants.LayerKind.GROUP &&
    layer.name === ORIGINALS_NAME && !layer.parent && !layer.visible;
}

function findProductLayer(doc, id) {
  const index = indexOfLayer(doc.layers, id);
  if (index >= 0) return { siblings: doc.layers, index, container: null };
  for (const layer of doc.layers) {
    if (!isOriginalsGroup(layer)) continue;
    const index = indexOfLayer(layer.layers, id);
    if (index >= 0) return { siblings: layer.layers, index, container: layer };
  }
  return null;
}

function requireProductLayer(doc, ref, roleLabel) {
  if (!ref) throw userError("Select the " + roleLabel + " layer, then click \"Set " + roleLabel + "\".");
  if (doc.id !== ref.documentID) throw userError("The " + roleLabel +
    " was set in another document. Switch back to it, or click Clear roles and set both layers here.");
  const found = findProductLayer(doc, ref.layerID);
  if (!found) throw userError("The " + roleLabel +
    " was deleted or is inside a group. Move it out of the group, or set a different layer.");
  const { siblings: layers, index, container } = found;
  const layer = layers[index];
  const problem = getLayerProblem(layer, true);
  if (problem) throw userError("The " + roleLabel + " cannot be used. " + problem);
  if (layer.linkedLayers && layer.linkedLayers.length) {
    throw userError("The " + roleLabel + " is linked to another layer. Select it and choose Layer > Unlink Layers.");
  }
  if (layer.isClippingMask || (index > 0 && layers[index - 1].isClippingMask)) {
    throw userError("The " + roleLabel +
      " is part of a clipping mask. Choose Layer > Release Clipping Mask on the clipped layer.");
  }
  if (layer.blendMode !== constants.BlendMode.NORMAL || layer.opacity !== 100 || layer.fillOpacity !== 100) {
    throw userError("In the Layers panel, set the " + roleLabel +
      " to Normal blending, 100% Opacity and 100% Fill.");
  }
  return { layer, index, container };
}

function requireRoles(doc, assigned) {
  requireProductDocument(doc);
  const source = requireProductLayer(doc, assigned.source, "original photo");
  const cutout = requireProductLayer(doc, assigned.cutout, "product cutout");
  if (source.layer.id === cutout.layer.id) throw userError("The original photo and the product cutout must be two different layers. Select another layer for one of them.");
  if (source.container?.id !== cutout.container?.id) {
    throw userError("One layer is in a hidden \"" + ORIGINALS_NAME +
      "\" group and the other is not. Use two layers from the same place.");
  }
  const upper = source.index < cutout.index ? source.layer : cutout.layer;
  return {
    source: source.layer,
    cutout: cutout.layer,
    anchor: source.container || upper,
    originals: source.container
  };
}

const COLOR_COPY_NAME = /^([\s\S]*) \[Shadow color (100|[1-9]?\d)%\]$/;

// Shadow Color on a layer outside a generated group. The recolored copy sits directly above
// its unmixed source, so either one can be selected and changes always start from the source.
function requireColorLayer(doc) {
  requireRGBDocument(doc, "Shadow Color");
  requireSupportedBitDepth(doc);
  const usable = (layer) => isSupportedLayer(layer) && !layer.locked;
  const selected = requireSingleLayer(doc);
  if (selected.kind === constants.LayerKind.GROUP) {
    throw userError("\"" + selected.name + "\" is not a complete Product + Shadow group made by this plugin." +
      " Select an unmixed layer, or a group whose layers have not been renamed, added or removed.");
  }
  requireUsableLayer(selected, true);
  const siblings = selected.parent ? selected.parent.layers : doc.layers;
  const index = indexOfLayer(siblings, selected.id);
  const selectedMatch = COLOR_COPY_NAME.exec(selected.name);
  const sourceIndex = selectedMatch ? index + 1 : index;
  const source = siblings[sourceIndex];
  if (selectedMatch && (!usable(source) || source.name !== selectedMatch[1])) {
    throw userError("Shadow Color needs the unmixed layer \"" + selectedMatch[1] +
      "\" directly below this one, unlocked and with that exact name. Put it back there, or select another unmixed layer.");
  }
  const above = sourceIndex > 0 ? siblings[sourceIndex - 1] : null;
  const match = above ? COLOR_COPY_NAME.exec(above.name) : null;
  const copy = match && match[1] === source.name ? above : null;
  if (copy && !usable(copy)) throw userError("\"" + copy.name + "\" above this layer is locked. Turn off its locks at the top of the Layers panel.");
  const next = copy ? siblings[sourceIndex - 2] : above;
  if ([source, copy, next].some((layer) => layer && layer.isClippingMask)) {
    throw userError("Shadow Color cannot use a layer that is part of a clipping mask." +
      " Delete the clipped layer, or choose Layer > Release Clipping Mask on it.");
  }
  return { source, copy, pct: copy ? Number(match[2]) : null };
}

function sameBounds(a, b) {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

function hasArea(bounds) {
  return bounds.right > bounds.left && bounds.bottom > bounds.top;
}

function shadowLayerName(pct) {
  return SHADOW_PREFIX + pct + "% [Color Unmix 2.0]";
}

function getOutputLayers(group) {
  if (!group || group.kind !== constants.LayerKind.GROUP) return null;
  const layers = group.layers;
  if (!layers || layers.length !== 3) return null;
  const product = layers[0];
  const shadow = layers[1];
  const baseline = layers[2];
  const match = SHADOW_NAME.exec(shadow.name);
  const empty = baseline.name === EMPTY_BASELINE_NAME;
  if (product.kind !== constants.LayerKind.NORMAL ||
      shadow.kind !== constants.LayerKind.NORMAL || !match ||
      baseline.kind !== constants.LayerKind.NORMAL || !(empty || baseline.name === BASELINE_NAME)) return null;
  return { group, product, shadow, baseline, empty, pct: Number(match[1]) };
}

function selectedOutput(doc) {
  if (!doc || !doc.activeLayers || doc.activeLayers.length !== 1) return null;
  const selected = doc.activeLayers[0];
  return getOutputLayers(selected.kind === constants.LayerKind.GROUP ? selected : selected.parent);
}

function requireEditableOutput(doc, groupID) {
  requireProductDocument(doc);
  const output = selectedOutput(doc);
  if (!output || (groupID !== undefined && groupID !== output.group.id)) {
    throw userError("Select a Product + Shadow group made by this plugin, or one of its layers." +
      " Its layers must not be renamed, added or removed.");
  }
  const { shadow, baseline } = output;
  if (!baseline.allLocked || baseline.visible) {
    throw userError("Shadow Color needs \"" + baseline.name + "\" to stay hidden and fully locked. Hide it and lock all.");
  }
  if (shadow.locked) throw userError("\"" + shadow.name + "\" is locked. Turn off its locks at the top of the Layers panel.");
  if (shadow.isClippingMask) {
    throw userError("\"" + shadow.name + "\" is clipped to another layer. Choose Layer > Release Clipping Mask on it.");
  }
  if (!sameBounds(shadow.boundsNoEffects, baseline.boundsNoEffects)) {
    throw userError("\"" + shadow.name + "\" was moved or edited, so it no longer lines up with its saved source." +
      " Undo that change, or create the group again.");
  }
  return output;
}

// Photoshop's native 16-bit range, and the Imaging API default (fullRange: false).
// readPixels and writePixels both rely on that default.
const MAX_16_BIT = 32768;
const INCOMPLETE_READ = "Photoshop returned unexpected pixel data, so nothing was written." +
  " Try again. If it keeps happening, save your work and restart Photoshop.";

async function readPixels(doc, layer, preserveAlpha) {
  const componentSize = getDocBits(doc) === 16 ? 16 : 8;
  const step = "reading pixels";
  const options = { documentID: doc.id, layerID: layer.id };
  // Requesting a componentSize from a 16-bit document can fail with error -32005. Without
  // these options Photoshop returns the document's own depth and color space (always RGB here).
  if (componentSize === 8) Object.assign(options, { colorSpace: "RGB", componentSize });
  if (preserveAlpha) options.applyAlpha = false;
  const { imageData, sourceBounds } = await photoshopStep(step, doc, () => imaging.getPixels(options));
  try {
    const { width, height, components, colorProfile } = imageData;
    if (components !== 3 && components !== 4) {
      throw userError("Photoshop returned " + components +
        " color channels per pixel, but Color Unmix needs RGB. Check that Image > Mode is RGB Color and try again.");
    }
    if (!width || !height || !sourceBounds ||
        !Number.isFinite(sourceBounds.left) || !Number.isFinite(sourceBounds.top)) {
      throw userError("\"" + layer.name + "\" has no usable pixels. Select a layer that contains image pixels.");
    }
    const data = await photoshopStep(step, doc, () => imageData.getData({ chunky: true }));
    if (data.length !== width * height * components) throw userError(INCOMPLETE_READ +
      " Details: got " + data.length + " values, expected " + width * height * components + ".");
    if (data.BYTES_PER_ELEMENT !== componentSize / 8) {
      throw userError(INCOMPLETE_READ +
        " Details: got " + data.BYTES_PER_ELEMENT * 8 + "-bit pixels, expected " + componentSize + "-bit.");
    }
    // Keep an owned copy because getData's backing storage is host-specific.
    const owned = componentSize === 16 ? Uint16Array.from(data) : Uint8Array.from(data);
    return { data: owned, max: componentSize === 16 ? MAX_16_BIT : 255, width, height, components, colorProfile, sourceBounds };
  } finally {
    imageData.dispose();
  }
}

async function writePixels(doc, layer, frame, data, commandName, context) {
  checkCancelled(context);
  const { width, height, colorProfile, sourceBounds } = frame;
  const step = "writing pixels";
  const image = await photoshopStep(step, doc, () => imaging.createImageDataFromBuffer(data, {
    width, height, components: 4, colorSpace: "RGB",
    colorProfile: colorProfile || "sRGB IEC61966-2.1"
  }));
  try {
    checkCancelled(context);
    await photoshopStep(step, doc, () => imaging.putPixels({
      documentID: doc.id,
      layerID: layer.id,
      imageData: image,
      replace: true,
      targetBounds: { left: sourceBounds.left, top: sourceBounds.top },
      commandName
    }));
  } finally {
    image.dispose();
  }
  checkCancelled(context);
}

async function unmixFrame(frame, options, context, commandName) {
  const { data, width, height, components, max } = frame;
  const totalPixels = width * height;
  const rgba = max === 255 ? new Uint8Array(totalPixels * 4) : new Uint16Array(totalPixels * 4);
  const targetRGB = scaleTargetRGB(options.targetRGB, max);
  let changedPixels = 0;
  let nonTransparent = false;

  checkCancelled(context);
  for (let pixel = 0; pixel < totalPixels; pixel++) {
    const input = pixel * components;
    const output = pixel * 4;
    const r = data[input];
    const g = data[input + 1];
    const b = data[input + 2];
    const a = components === 4 ? data[input + 3] : max;
    const result = unmixFromTargetRGB(r, g, b, a, targetRGB, options, max);
    if (result.changed) changedPixels++;
    rgba[output] = result.changed ? result.rgb[0] : r;
    rgba[output + 1] = result.changed ? result.rgb[1] : g;
    rgba[output + 2] = result.changed ? result.rgb[2] : b;
    rgba[output + 3] = result.changed ? result.alpha : a;
    if (rgba[output + 3] > 0) nonTransparent = true;

    if ((pixel + 1) % 65536 === 0) {
      context.reportProgress({ value: 0.1 + ((pixel + 1) / totalPixels) * 0.63, commandName });
      await new Promise((resolve) => setTimeout(resolve, 0));
      checkCancelled(context);
    }
  }
  return { rgba, changedPixels, nonTransparent };
}

async function colorFrame(data, components, pct, context, max = 255) {
  checkCancelled(context);
  if (components === 4 && pct === 100) return data;
  const length = data.length / components * 4;
  const rgba = max === 255 ? new Uint8Array(length) : new Uint16Array(length);
  for (let input = 0, output = 0; input < data.length; input += components, output += 4) {
    const r = data[input];
    const g = data[input + 1];
    const b = data[input + 2];
    const alpha = components === 4 ? data[input + 3] : max;
    const rgb = alpha > 0 ? shadowColorRGB(r, g, b, pct, max) : [r, g, b];
    rgba[output] = rgb[0];
    rgba[output + 1] = rgb[1];
    rgba[output + 2] = rgb[2];
    rgba[output + 3] = alpha;
    if ((output + 4) % 262144 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      checkCancelled(context);
    }
  }
  return rgba;
}

async function runColorUnmix() {
  const initialDoc = requireDocument();
  const layerID = requireSingleLayer(initialDoc).id;
  const options = getUIOptions();
  const commandName = "Color Unmix";

  await runModal(async (context) => {
    const doc = requireDocument(initialDoc.id);
    requireRGBDocument(doc, "Color Unmix");
    requireSupportedBitDepth(doc);
    const src = requireSingleLayer(doc, layerID);
    requireUsableLayer(src);

    const changedPixels = await withHistory(context, doc, commandName, async () => {
      context.reportProgress({ value: 0.02, commandName });
      setStatus("Duplicating layer…");
      const duplicate = await photoshopStep("duplicating the layer", doc, () => src.duplicate());
      duplicate.name = src.name + "_unmix";

      setStatus("Reading pixels…");
      const frame = await readPixels(doc, duplicate, false);
      setStatus("Processing pixels…");
      const result = await unmixFrame(frame, options, context, commandName);

      context.reportProgress({ value: 0.9, commandName });
      setStatus("Writing pixels…");
      await writePixels(doc, duplicate, frame, result.rgba, commandName, context);
      return result.changedPixels;
    });
    setStatus("Done. " + changedPixels + " pixels changed. Target " + options.targetLabel +
      ". Tolerance " + options.tolerancePct + "%.");
  }, { commandName });
}

async function maskFromTransparencyOnly() {
  const initialDoc = requireDocument();
  const layerID = requireSingleLayer(initialDoc).id;
  const commandName = "Mask from Transparency";
  await runModal(async (context) => {
    const doc = requireDocument(initialDoc.id);
    const src = requireSingleLayer(doc, layerID);
    if (src.isBackgroundLayer) requireUsableLayer(src);
    if (src.allLocked) {
      throw userError("\"" + src.name + "\" is locked. Turn off its locks at the top of the Layers panel.");
    }

    await withHistory(context, doc, commandName, async () => {
      setStatus("Applying mask from transparency…");
      let failure = "";
      try {
        const [result] = await action.batchPlay([{
          _obj: "make",
          at: { _enum: "channel", _ref: "channel", _value: "mask" },
          new: { _class: "channel" },
          using: { _enum: "userMaskEnabled", _value: "transparency" }
        }], { synchronousExecution: true });
        if (result && result._obj === "error") failure = result.message || "Photoshop gave no reason.";
      } catch (error) {
        console.error(error);
        failure = stripErrorPrefix(error?.message || error);
      }
      if (failure) {
        throw userError("Photoshop could not make a mask from \"" + src.name +
          "\". Check that it is a pixel layer with transparency and does not already have a layer mask." +
          " Original error: " + failure);
      }
    });
    setStatus("Done. Mask from transparency applied.");
  }, { commandName });
}

async function createProductShadow(assigned, options, pct) {
  await runModal(async (context) => {
    const doc = requireDocument();
    const { source, cutout, anchor, originals } = requireRoles(doc, assigned);
    const cutoutBounds = cutout.boundsNoEffects;
    if (!hasArea(cutoutBounds)) throw userError("The product cutout \"" + cutout.name + "\" is empty. Set a layer that contains the cut-out product.");

    setStatus("Recovering shadow pixels…");
    context.reportProgress({ value: 0.05, commandName: PRODUCT_COMMAND });
    const frame = await readPixels(doc, source, true);
    const recovered = await unmixFrame(frame, options, context, PRODUCT_COMMAND);
    const rgba = await colorFrame(recovered.rgba, 4, pct, context);
    const baselineName = recovered.nonTransparent ? BASELINE_NAME : EMPTY_BASELINE_NAME;

    await withHistory(context, doc, PRODUCT_COMMAND, async () => {
      setStatus("Building Product + Shadow…");
      const placement = constants.ElementPlacement;
      const group = await doc.createLayerGroup({ name: GROUP_NAME, blendMode: constants.BlendMode.NORMAL });
      const currentIndex = indexOfLayer(doc.layers, group.id);
      if (currentIndex < 0 || doc.layers[currentIndex + 1]?.id !== anchor.id) {
        group.move(anchor, placement.PLACEBEFORE);
      }

      const baseline = await doc.createPixelLayer({ name: baselineName });
      if (baseline.parent?.id !== group.id) baseline.move(group, placement.PLACEINSIDE);
      baseline.visible = false;
      await writePixels(doc, baseline, frame, recovered.rgba, PRODUCT_COMMAND, context);
      baseline.allLocked = true;

      const shadow = await doc.createPixelLayer({ name: shadowLayerName(pct) });
      if (group.layers[0]?.id !== shadow.id || shadow.parent?.id !== group.id) {
        shadow.move(baseline, placement.PLACEBEFORE);
      }
      shadow.visible = true;
      await writePixels(doc, shadow, frame, rgba, PRODUCT_COMMAND, context);

      const product = await cutout.duplicate();
      product.move(shadow, placement.PLACEBEFORE);
      product.name = PRODUCT_PREFIX + cutout.name;
      product.visible = true;

      const output = getOutputLayers(group);
      const groupIndex = indexOfLayer(doc.layers, group.id);
      if (!output || output.product.id !== product.id || output.shadow.id !== shadow.id ||
          output.baseline.id !== baseline.id || groupIndex < 0 ||
          doc.layers[groupIndex + 1]?.id !== anchor.id || group.parent ||
          !sameBounds(product.boundsNoEffects, cutoutBounds) ||
          !sameBounds(shadow.boundsNoEffects, baseline.boundsNoEffects) ||
          baseline.visible || !baseline.allLocked) {
        throw userError(ARRANGEMENT_ERROR);
      }

      checkCancelled(context);
      if (!originals) {
        // Photoshop can keep visibility changes across Undo. A new hidden container
        // keeps both original layers' visibility flags intact in every history state.
        const holder = await doc.createLayerGroup({ name: ORIGINALS_NAME, blendMode: constants.BlendMode.NORMAL });
        let holderIndex = indexOfLayer(doc.layers, holder.id);
        if (holderIndex < 0 || doc.layers[holderIndex + 1]?.id !== anchor.id) {
          holder.move(anchor, placement.PLACEBEFORE);
        }
        holder.visible = false;
        const lower = anchor.id === source.id ? cutout : source;
        lower.move(holder, placement.PLACEINSIDE);
        anchor.move(lower, placement.PLACEBEFORE);
        holderIndex = indexOfLayer(doc.layers, holder.id);
        if (!isOriginalsGroup(holder) || holderIndex <= 0 ||
            doc.layers[holderIndex - 1]?.id !== group.id ||
            holder.layers[0]?.id !== anchor.id || holder.layers[1]?.id !== lower.id) {
          throw userError(ARRANGEMENT_ERROR);
        }
      }
      group.visible = true;
      doc.activeLayers = [group];
    });
    const shadowStatus = recovered.nonTransparent ? "" : " The recovered shadow is fully transparent.";
    setStatus("Created Product + Shadow at " + pct + "% color. Originals are in a hidden group." + shadowStatus);
  }, { commandName: PRODUCT_COMMAND });
}

async function applyShadowColor(documentID, groupID, pct) {
  await runModal(async (context) => {
    const doc = requireDocument(documentID);
    const { baseline, shadow, empty, pct: savedPct } = requireEditableOutput(doc, groupID);
    if (pct === savedPct) {
      setStatus("This shadow already uses " + pct + "% color.");
      return;
    }
    let frame;
    let rgba;
    if (!empty) {
      setStatus("Reading the saved shadow source…");
      frame = await readPixels(doc, baseline, true);
      rgba = await colorFrame(frame.data, frame.components, pct, context);
    }
    await withHistory(context, doc, COLOR_COMMAND, async () => {
      if (frame) await writePixels(doc, shadow, frame, rgba, COLOR_COMMAND, context);
      shadow.name = shadowLayerName(pct);
      if (!sameBounds(shadow.boundsNoEffects, baseline.boundsNoEffects)) {
        throw userError("Photoshop changed the shadow's size or position while recoloring it, so the change was not kept." +
          " Try again. If it keeps happening, create the group again.");
      }
    });
    setStatus("Shadow Color set to " + pct + "%.");
  }, { commandName: COLOR_COMMAND });
}

async function applyLayerShadowColor(documentID, sourceID, pct) {
  await runModal(async (context) => {
    const doc = requireDocument(documentID);
    const { source, copy, pct: savedPct } = requireColorLayer(doc);
    if (source.id !== sourceID) throw userError("The selected layer changed. Try again with the intended layer selected.");
    if (pct === savedPct) {
      setStatus("This layer already uses " + pct + "% color.");
      return;
    }
    setStatus("Reading pixels…");
    const frame = await readPixels(doc, source, true);
    const rgba = await colorFrame(frame.data, frame.components, pct, context, frame.max);
    await withHistory(context, doc, COLOR_COMMAND, async () => {
      const target = copy || await photoshopStep("duplicating the layer", doc, () => source.duplicate());
      await writePixels(doc, target, frame, rgba, COLOR_COMMAND, context);
      target.name = source.name + " [Shadow color " + pct + "%]";
      if (!copy) {
        const siblings = source.parent ? source.parent.layers : doc.layers;
        if (siblings[indexOfLayer(siblings, source.id) - 1]?.id !== target.id) {
          target.move(source, constants.ElementPlacement.PLACEBEFORE);
        }
        target.visible = true;
        // Both layers together would show the shadow twice.
        source.visible = false;
      }
      doc.activeLayers = [target];
    });
    setStatus("Shadow Color set to " + pct + "%." + (copy ? "" : " The unmixed layer is hidden below the new one."));
  }, { commandName: COLOR_COMMAND });
}

function bindSectionToggles() {
  document.querySelectorAll("[data-toggle]").forEach((header) => {
    const section = $(header.dataset.toggle);
    const button = header.querySelector("sp-action-button");
    const caret = header.querySelector(".caret");
    header.addEventListener("click", () => {
      section.classList.toggle("collapsed");
      const expanded = !section.classList.contains("collapsed");
      button.setAttribute("aria-expanded", String(expanded));
      caret.textContent = expanded ? "▾" : "▸";
    });
  });
}

function readFiniteField(id) {
  const value = String($(id).value ?? "").trim();
  return value === "" ? NaN : Number(value);
}

const INVALID_TARGET = "Enter a target color as 3 or 6 hex digits, such as #FFFFFF, and a tolerance from 0 to 100.";

function readProductOptions() {
  const target = tryParseCompleteHex($("hexInput").value);
  const values = ["rInput", "gInput", "bInput"].map(readFiniteField);
  const tolerancePct = readFiniteField("tolerancePct");
  if (!target || values.some((value) => !Number.isFinite(value)) || !Number.isFinite(tolerancePct)) return null;
  const { r, g, b, hex } = target;
  return { targetRGB: { r, g, b }, targetLabel: hex, tolerancePct: clamp(tolerancePct, 0, 100) };
}

function getState() {
  if (!panelVisible || busy) return null;
  try {
    const doc = app.activeDocument;
    if (!doc) return { problem: "Open an image to see a preview." };
    requireRGBDocument(doc, "Live Preview");
    const options = readProductOptions();
    if (!options) return { problem: INVALID_TARGET };

    if (roles.source || roles.cutout) {
      const { source, cutout } = requireRoles(doc, roles);
      return { document: doc, componentSize: getDocBits(doc), source, cutout, options, shadowColorPct, productMode: true };
    }
    const source = requireSingleLayer(doc);
    requireUsableLayer(source);
    return { document: doc, componentSize: getDocBits(doc), source, cutout: null, options, shadowColorPct: 100 };
  } catch (error) {
    return { problem: explainError(error, "reading the selection") };
  }
}

async function inspectPreviewCutout(doc, cutout) {
  // A duplicated cutout in Product + Shadow is visible even if its original is hidden.
  const parent = cutout.parent;
  if (cutout.kind !== constants.LayerKind.NORMAL || (parent && !isOriginalsGroup(parent)) ||
      cutout.isClippingMask || cutout.blendMode !== constants.BlendMode.NORMAL ||
      cutout.opacity !== 100 || cutout.fillOpacity !== 100) return null;

  const [info] = await action.batchPlay([{
    _obj: "get",
    _target: [{ _ref: "layer", _id: cutout.id }, { _ref: "document", _id: doc.id }]
  }], {});
  if (!info || info._obj === "error" || info.hasVectorMask !== false ||
      info.hasFilterMask !== false || info.layerFXVisible !== false ||
      info.layerEffects || info.blendOptions || info.parentLayerID !== (parent?.id ?? -1)) return null;

  const channels = info.channelRestrictions?.map((channel) => channel._value);
  if (!channels || channels.length !== 3 ||
      !["red", "grain", "blue"].every((channel) => channels.includes(channel))) return null;

  if (info.hasUserMask === false || info.userMaskEnabled === false) {
    return { mask: "none", opacityPct: 100 };
  }
  if (info.hasUserMask === true && info.userMaskEnabled === true &&
      info.userMaskDensity === 255 && info.userMaskFeather === 0) {
    // Photoshop 2027 returns the raw layer alpha and the user mask in separate reads.
    return { mask: "raw-user-mask", opacityPct: 100 };
  }
  return null;
}

function invalidatePreview() {
  if (!previewController) return;
  try {
    previewController.invalidate();
  } catch (error) {
    console.error("Color Unmix preview could not refresh", error);
  }
}

function roleText(doc, ref) {
  if (!ref) return "Unassigned";
  if (!doc || doc.id !== ref.documentID) return "Other document";
  const found = findProductLayer(doc, ref.layerID);
  return found ? found.siblings[found.index].name : "Missing or moved into a group";
}

function readOutputForUI(doc) {
  try {
    return requireEditableOutput(doc);
  } catch (error) {
    return null;
  }
}

function readColorLayerForUI(doc) {
  try {
    if (!doc || selectedOutput(doc)) return {};
    return { layer: requireColorLayer(doc) };
  } catch (error) {
    return { message: explainError(error, "checking the selected layer") };
  }
}

function updateShadowReadout() {
  $("cuShadowColorValue").textContent = shadowColorPct + "%";
}

function refreshProductUI() {
  if (!$("cuProductSection")) return;
  const doc = app.activeDocument;
  const sourceLabel = roleText(doc, roles.source);
  const cutoutLabel = roleText(doc, roles.cutout);
  for (const [id, label] of [["cuProductSourceName", sourceLabel], ["cuProductCutoutName", cutoutLabel]]) {
    $(id).textContent = label;
    $(id).setAttribute("title", label);
  }

  let message = "";
  try {
    requireRoles(doc, roles);
  } catch (error) {
    message = explainError(error, "checking the assigned layers");
  }
  if (!message && !readProductOptions()) message = INVALID_TARGET;
  $("cuProductMessage").textContent = message;
  $("cuProductCreate").disabled = busy || !!message || !readProductOptions();
  $("cuProductSetSource").disabled = busy || !doc;
  $("cuProductSetCutout").disabled = busy || !doc;
  $("cuProductClear").disabled = busy || !(roles.source || roles.cutout);

  const output = readOutputForUI(doc);
  let { layer: colorLayer, message: colorMessage } = output ? {} : readColorLayerForUI(doc);
  if (!output && !colorLayer && !colorMessage) {
    try {
      if (selectedOutput(doc)) requireEditableOutput(doc);
    } catch (error) {
      colorMessage = explainError(error, "checking the selected group");
    }
  }
  const savedPct = output ? output.pct : colorLayer?.pct ?? null;
  const editedID = output ? output.group.id : colorLayer?.copy?.id;
  const key = savedPct !== null ? doc.id + "/" + editedID + "/" + savedPct : "";
  if (key && key !== selectedOutputKey) {
    shadowColorPct = savedPct;
    $("cuShadowColor").value = String(shadowColorPct);
  }
  selectedOutputKey = key;
  updateShadowReadout();
  $("cuShadowApply").disabled = busy || !(output || colorLayer);
  let hint = colorMessage || "Select an unmixed layer, or a generated group or one of its layers.";
  if (output) hint = "Selected group uses " + output.pct + "% color.";
  else if (colorLayer?.copy) hint = "Selected layer uses " + colorLayer.pct + "% color.";
  else if (colorLayer) hint = "Use this on a layer you already unmixed. The result goes on a new layer.";
  $("cuShadowOutputHint").textContent = hint;
}

function refreshPanel() {
  refreshDocInfo();
  $("maskBtn").disabled = busy;
  try {
    refreshProductUI();
  } catch (error) {
    console.error("Color Unmix could not refresh Product + Shadow controls", error);
    if ($("cuProductMessage")) $("cuProductMessage").textContent = explainError(error, "updating these controls");
  }
  invalidatePreview();
}

function assignRole(role, label) {
  const doc = requireDocument();
  requireProductDocument(doc);
  const layer = requireSingleLayer(doc);
  const ref = { documentID: doc.id, layerID: layer.id };
  requireProductLayer(doc, ref, label);
  const other = roles[role === "source" ? "cutout" : "source"];
  if (other && other.documentID === ref.documentID && other.layerID === ref.layerID) {
    throw userError("The original photo and the product cutout must be two different layers. Select another layer for one of them.");
  }
  roles = { ...roles, [role]: ref };
  setStatus("Assigned " + layer.name + " as " + label + ".");
}

async function runPanelTask(action, task) {
  if (busy) return;
  busy = true;
  userCancelled = false;
  refreshPanel();
  try {
    await task();
  } catch (error) {
    const message = userCancelled ? "Cancelled." : explainError(error, action);
    if (message !== "Cancelled.") console.error(error);
    setStatus(message === "Cancelled." ? message : "Error: " + message);
  } finally {
    busy = false;
    refreshPanel();
  }
}

function bindProductUI() {
  if (!$("cuProductSection")) return;
  $("cuProductSetSource").addEventListener("click", () => runPanelTask("setting the original photo", () => assignRole("source", "original photo")));
  $("cuProductSetCutout").addEventListener("click", () => runPanelTask("setting the product cutout", () => assignRole("cutout", "product cutout")));
  $("cuProductClear").addEventListener("click", () => {
    roles = { source: null, cutout: null };
    setStatus("Cleared the assigned roles.");
    refreshPanel();
  });
  $("cuProductCreate").addEventListener("click", () => runPanelTask("creating Product + Shadow", () => {
    const options = readProductOptions();
    if (!options) throw userError(INVALID_TARGET);
    return createProductShadow(roles, options, shadowColorPct);
  }));
  function onColorInput() {
    const value = Number($("cuShadowColor").value);
    if (!Number.isFinite(value)) return;
    shadowColorPct = Math.round(clamp(value, 0, 100));
    updateShadowReadout();
    invalidatePreview();
  }
  $("cuShadowColor").addEventListener("input", onColorInput);
  $("cuShadowColor").addEventListener("change", onColorInput);
  $("cuShadowApply").addEventListener("click", () => runPanelTask("applying Shadow Color", () => {
    const doc = requireDocument();
    if (!selectedOutput(doc)) {
      return applyLayerShadowColor(doc.id, requireColorLayer(doc).source.id, shadowColorPct);
    }
    const { group } = requireEditableOutput(doc);
    return applyShadowColor(doc.id, group.id, shadowColorPct);
  }));
}

function bindUI() {
  if (document.body.dataset.bound) return;
  document.body.dataset.bound = "1";

  bindSectionToggles();
  bindProductUI();

  $("hexInput").addEventListener("input", () => {
    if (syncRGBFromHex(false)) updateMiniSwatch();
    else $("targetMeta").textContent = "RGB invalid";
    refreshPanel();
  });
  $("hexInput").addEventListener("change", () => {
    try {
      syncRGBFromHex(true);
      updateMiniSwatch();
    } catch (error) {
      setStatus("Error: " + explainError(error, "reading the target color"));
    }
    refreshPanel();
  });

  ["rInput", "gInput", "bInput"].forEach((id) => {
    $(id).addEventListener("input", () => {
      syncHexFromRGB(false);
      updateMiniSwatch();
      refreshPanel();
    });
    $(id).addEventListener("change", () => {
      syncHexFromRGB(true);
      updateMiniSwatch();
      refreshPanel();
    });
  });

  $("toleranceRange").addEventListener("input", () => {
    syncToleranceInputs("range");
    refreshPanel();
  });
  $("toleranceRange").addEventListener("change", () => {
    syncToleranceInputs("range");
    refreshPanel();
  });
  $("tolerancePct").addEventListener("input", () => {
    syncToleranceInputs("number", false);
    refreshPanel();
  });
  $("tolerancePct").addEventListener("change", () => {
    syncToleranceInputs("number");
    refreshPanel();
  });

  $("useFgBtn").addEventListener("click", () => runPanelTask("reading the foreground color", () => {
    applyForegroundColorToUI();
    setStatus("Foreground color loaded.");
  }));
  $("refreshBtn").addEventListener("click", refreshPanel);
  $("runBtn").addEventListener("click", () => runPanelTask("running Color Unmix", runColorUnmix));
  $("maskBtn").addEventListener("click", () => runPanelTask("making the mask", maskFromTransparencyOnly));

  syncHexFromRGB();
  syncToleranceInputs("number");
  updateMiniSwatch();
}

const refreshEvents = ["select", "show", "hide", "set", "make", "delete", "move", "open", "close",
  "rename", "undo", "convertMode"];

function scheduleRefresh() {
  if (!panelVisible || busy || refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    if (panelVisible && !busy) refreshPanel();
  }, 0);
}

async function registerPanelNotifications() {
  try {
    await action.addNotificationListener(refreshEvents, scheduleRefresh);
    return true;
  } catch (error) {
    console.error("Color Unmix could not subscribe to Photoshop notifications", error);
    setStatus("The panel cannot update by itself. After changing layers or documents, open the Document section and click Refresh.");
    return false;
  }
}

function showPanel() {
  panelVisible = true;
  bindUI();

  if (!previewController) {
    try {
      const { createPreview } = require("./preview.js");
      previewController = createPreview({
        app, imaging, unmixFromTargetRGB, getState,
        isPanelVisible: () => panelVisible,
        explainError: (error) => explainError(error, "drawing the preview"),
        inspectCutout: inspectPreviewCutout,
        withReadScope: (read) => core.executeAsModal(read, { commandName: "Color Unmix Preview" }),
        transformShadowRGB: ([r, g, b], pct) => shadowColorRGB(r, g, b, pct)
      });
    } catch (error) {
      console.error("Color Unmix preview could not initialize", error);
      setStatus("Live Preview could not start, but the other tools still work. Reload the plugin to try again. Original error: " +
        stripErrorPrefix(error?.message || error));
    }
  }

  refreshPanel();
  if (!notificationRegistration) {
    notificationRegistration = registerPanelNotifications();
  }
}

function hidePanel() {
  panelVisible = false;
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  invalidatePreview();
}

async function destroyPanel() {
  hidePanel();
  const controller = previewController;
  previewController = null;
  if (controller) controller.dispose();

  const registration = notificationRegistration;
  notificationRegistration = undefined;
  if (registration && await registration) {
    await action.removeNotificationListener(refreshEvents, scheduleRefresh);
  }
}

entrypoints.setup({
  panels: {
    whiteUnmixPanel: { show: showPanel, hide: hidePanel, destroy: destroyPanel }
  }
});
