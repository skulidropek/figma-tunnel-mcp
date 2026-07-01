// Полная выгрузка проекта Figma в один ZIP (работает локально, без REST/лимитов):
//   png/    — PNG контейнеров (фреймы, компоненты, группы, инстансы, секции)
//   svg/    — SVG векторов/иконок
//   images/ — оригинальные растровые image-fills (по хешу)
//   document-tree.json — дерево ВСЕХ слоёв со свойствами
//   screens_index.json — карта PNG

var PNG_TYPES = ["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE", "GROUP", "SECTION"];
var SVG_TYPES = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "POLYGON"];

function sanitize(name) {
  if (!name) name = "unnamed";
  var s = name.replace(/[\\/:*?"<>|]/g, "_").trim();
  if (s.length > 80) s = s.substring(0, 80);
  return s || "unnamed";
}

function inList(t, list) { return list.indexOf(t) !== -1; }

// Безопасно читаем свойство; figma.mixed -> "MIXED"
function tryset(o, key, fn) {
  try {
    var x = fn();
    if (x === figma.mixed) x = "MIXED";
    if (x !== undefined) o[key] = x;
  } catch (e) { /* свойство недоступно для этого типа */ }
}

function serializeProps(node) {
  var o = { id: node.id, name: node.name, type: node.type };
  tryset(o, "visible", function () { return node.visible; });
  tryset(o, "locked", function () { return node.locked; });
  tryset(o, "x", function () { return node.x; });
  tryset(o, "y", function () { return node.y; });
  tryset(o, "width", function () { return node.width; });
  tryset(o, "height", function () { return node.height; });
  tryset(o, "rotation", function () { return node.rotation; });
  tryset(o, "opacity", function () { return node.opacity; });
  tryset(o, "blendMode", function () { return node.blendMode; });
  tryset(o, "cornerRadius", function () { return node.cornerRadius; });
  tryset(o, "fills", function () { return node.fills; });
  tryset(o, "strokes", function () { return node.strokes; });
  tryset(o, "strokeWeight", function () { return node.strokeWeight; });
  tryset(o, "effects", function () { return node.effects; });
  tryset(o, "layoutMode", function () { return node.layoutMode; });
  tryset(o, "itemSpacing", function () { return node.itemSpacing; });
  tryset(o, "paddingLeft", function () { return node.paddingLeft; });
  tryset(o, "paddingRight", function () { return node.paddingRight; });
  tryset(o, "paddingTop", function () { return node.paddingTop; });
  tryset(o, "paddingBottom", function () { return node.paddingBottom; });
  tryset(o, "primaryAxisAlignItems", function () { return node.primaryAxisAlignItems; });
  tryset(o, "counterAxisAlignItems", function () { return node.counterAxisAlignItems; });
  tryset(o, "characters", function () { return node.characters; });
  tryset(o, "fontName", function () { return node.fontName; });
  tryset(o, "fontSize", function () { return node.fontSize; });
  tryset(o, "letterSpacing", function () { return node.letterSpacing; });
  tryset(o, "lineHeight", function () { return node.lineHeight; });
  tryset(o, "textAlignHorizontal", function () { return node.textAlignHorizontal; });
  tryset(o, "textAlignVertical", function () { return node.textAlignVertical; });
  tryset(o, "textCase", function () { return node.textCase; });
  tryset(o, "textDecoration", function () { return node.textDecoration; });
  tryset(o, "componentId", function () { return node.componentId; });
  return o;
}

function walk(node, pageName, acc) {
  var t = node.type;
  var renderable = node.visible !== false;
  var w = 0, h = 0;
  try { w = node.width; h = node.height; } catch (e) {}

  if (renderable && w >= 1 && h >= 1) {
    if (inList(t, PNG_TYPES)) acc.png.push({ node: node, page: pageName });
    if (inList(t, SVG_TYPES)) acc.svg.push({ node: node, page: pageName });
  }

  // собираем хеши растровых заливок
  try {
    var fills = node.fills;
    if (Array.isArray(fills)) {
      for (var k = 0; k < fills.length; k++) {
        var f = fills[k];
        if (f && f.type === "IMAGE" && f.imageHash) acc.images[f.imageHash] = true;
      }
    }
  } catch (e) {}

  var o = serializeProps(node);
  if ("children" in node) {
    o.children = [];
    for (var i = 0; i < node.children.length; i++) {
      o.children.push(walk(node.children[i], pageName, acc));
    }
  }
  return o;
}

function extForImage(bytes) {
  if (bytes.length > 3 && bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes.length > 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) return "jpg";
  if (bytes.length > 5 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "gif";
  if (bytes.length > 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return "webp";
  return "bin";
}

async function main() {
  if (typeof figma.loadAllPagesAsync === "function") {
    await figma.loadAllPagesAsync();
  }

  var acc = { png: [], svg: [], images: {} };
  var treeRoot = { name: figma.root.name, type: "DOCUMENT", pages: [] };

  var pages = figma.root.children;
  for (var p = 0; p < pages.length; p++) {
    var page = pages[p];
    var pageObj = { id: page.id, name: page.name, type: "PAGE", children: [] };
    for (var c = 0; c < page.children.length; c++) {
      pageObj.children.push(walk(page.children[c], page.name, acc));
    }
    treeRoot.pages.push(pageObj);
  }

  var imageHashes = Object.keys(acc.images);
  var total = acc.png.length + acc.svg.length + imageHashes.length;

  figma.ui.postMessage({
    type: "start",
    total: total,
    counts: { png: acc.png.length, svg: acc.svg.length, images: imageHashes.length }
  });

  var index = [];
  var done = 0;
  var fail = 0;

  // 1) PNG контейнеров
  for (var a = 0; a < acc.png.length; a++) {
    var t1 = acc.png[a].node;
    done++;
    var fn1 = sanitize(t1.name) + "__" + t1.id.replace(/[:;]/g, "-") + ".png";
    try {
      var b1 = await t1.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 1 } });
      figma.ui.postMessage({ type: "file", path: "png/" + fn1, bytes: b1, i: done, total: total, label: t1.name });
      index.push({ id: t1.id, name: t1.name, type: t1.type, page: acc.png[a].page, png: "png/" + fn1 });
    } catch (e) {
      figma.ui.postMessage({ type: "error", i: done, total: total, label: t1.name, message: String(e) });
      fail++;
    }
  }

  // 2) SVG векторов
  for (var s = 0; s < acc.svg.length; s++) {
    var t2 = acc.svg[s].node;
    done++;
    var fn2 = sanitize(t2.name) + "__" + t2.id.replace(/[:;]/g, "-") + ".svg";
    try {
      var b2 = await t2.exportAsync({ format: "SVG" });
      figma.ui.postMessage({ type: "file", path: "svg/" + fn2, bytes: b2, i: done, total: total, label: t2.name });
    } catch (e) {
      figma.ui.postMessage({ type: "error", i: done, total: total, label: t2.name, message: String(e) });
      fail++;
    }
  }

  // 3) Оригинальные image-fills
  for (var im = 0; im < imageHashes.length; im++) {
    var hash = imageHashes[im];
    done++;
    try {
      var image = figma.getImageByHash(hash);
      if (!image) { continue; }
      var b3 = await image.getBytesAsync();
      var ext = extForImage(b3);
      var safeHash = hash.replace(/[^a-zA-Z0-9_-]/g, "_");
      figma.ui.postMessage({ type: "file", path: "images/" + safeHash + "." + ext, bytes: b3, i: done, total: total, label: "image " + safeHash });
    } catch (e) {
      figma.ui.postMessage({ type: "error", i: done, total: total, label: "image " + hash, message: String(e) });
      fail++;
    }
  }

  // 4) JSON-файлы
  figma.ui.postMessage({ type: "textfile", path: "document-tree.json", text: JSON.stringify(treeRoot) });
  figma.ui.postMessage({ type: "textfile", path: "screens_index.json", text: JSON.stringify(index, null, 2) });

  figma.ui.postMessage({
    type: "done",
    png: acc.png.length,
    svg: acc.svg.length,
    images: imageHashes.length,
    fail: fail
  });
}

figma.showUI(__html__, { width: 400, height: 320 });
main().catch(function (e) {
  figma.ui.postMessage({ type: "fatal", message: String(e) });
});
