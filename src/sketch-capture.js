import { captureFonts } from "./review-theme.js";
/* global document, scrollX, scrollY, innerWidth, innerHeight, SVGGeometryElement, window, IntersectionObserver, getComputedStyle */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isUuidV7 } from "./plan-state.js";

export class SketchError extends Error {
  /** @param {string} message @param {number} [status] @param {unknown} [response] */
  constructor(message, status, response) {
    super(message);
    this.status = status;
    this.response = response;
  }
}
/** @param {string|Buffer} bytes */
export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const stableKey = /^[a-zA-Z0-9][-a-zA-Z0-9_]{0,79}$/;
const media = new Map(
  Object.entries({
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
  }),
);
/** @param {string} cwd */
export function loadSources(cwd) {
  const root = realpathSync(path.join(cwd, "sketches"));
  if (root !== path.join(realpathSync(cwd), "sketches"))
    throw new SketchError("Use a local sketches directory.");
  /** @param {string} name */
  function load(name) {
    if (
      typeof name !== "string" ||
      !name
        .split("/")
        .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))
    )
      throw new SketchError("Screen paths must be relative to sketches/.");
    const file = path.join(root, name);
    if (realpathSync(file) !== file || !lstatSync(file).isFile())
      throw new SketchError(
        "Screen sources must be regular files inside sketches/.",
      );
    return readFileSync(file);
  }
  const boardBytes = load("board.json");
  /** @type {{screens:{id:string,name:string,source:string,sample_keys:string[],plan_subjects:string[]}[],assets:string[]}} */
  const board = JSON.parse(boardBytes.toString());
  if (
    !board ||
    !Array.isArray(board.screens) ||
    board.screens.length < 1 ||
    board.screens.length > 32 ||
    !Array.isArray(board.assets) ||
    !board.assets.every((asset) => typeof asset === "string")
  )
    throw new SketchError(
      "board.json requires 1–32 screens and an assets array.",
    );
  const ids = new Set();
  for (const screen of board.screens) {
    if (
      !screen ||
      typeof screen.id !== "string" ||
      !stableKey.test(screen.id) ||
      typeof screen.name !== "string" ||
      !screen.name.trim() ||
      Buffer.byteLength(screen.name) > 256 ||
      screen.name.includes("\0") ||
      typeof screen.source !== "string" ||
      !screen.source.endsWith(".html") ||
      ids.has(screen.id)
    )
      throw new SketchError(
        "Each screen needs a unique id, a name and an HTML source.",
      );
    for (const field of /** @type {const} */ ([
      "sample_keys",
      "plan_subjects",
    ])) {
      if (screen[field] === undefined) screen[field] = [];
      const references = screen[field];
      if (
        !Array.isArray(references) ||
        references.length > 256 ||
        !references.every(isUuidV7)
      )
        throw new SketchError(
          "sample_keys and plan_subjects must be arrays of Plan subject UUIDs.",
        );
    }
    ids.add(screen.id);
  }
  const files = new Map([["board.json", boardBytes]]);
  for (const name of [
    ...board.assets,
    ...board.screens.map((screen) => screen.source),
  ]) {
    if (!media.has(path.extname(name)))
      throw new SketchError(
        "Use HTML, CSS, images or WOFF2 fonts for screen sources.",
      );
    files.set(name, load(name));
  }
  return { board, files };
}

// Playwright runs this function inside the screen's document.
/** @param {string} source */
export function bindPlanValues(source) {
  const plan = JSON.parse(source);
  for (const element of document.querySelectorAll("[data-plan-pointer]")) {
    const pointer = element.getAttribute("data-plan-pointer") ?? "";
    if (
      (pointer !== "" && !pointer.startsWith("/")) ||
      /~(?:[^01]|$)/.test(pointer)
    )
      return "Invalid data-plan-pointer.";
    let value = plan;
    for (const token of pointer.split("/").slice(1)) {
      const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
      if (
        value === null ||
        typeof value !== "object" ||
        (Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/.test(key)) ||
        !Object.hasOwn(value, key)
      )
        return "A data-plan-pointer must identify a value in the Plan.";
      value = value[key];
    }
    if (!["string", "number", "boolean"].includes(typeof value))
      return "A data-plan-pointer must identify a scalar example value.";
    element.textContent = String(value);
  }
  return null;
}

/** @typedef {{x:number,y:number,width:number,height:number}} HitRect */

/** @param {{captureHeight:number,destinations:{id:string,source:string}[],includeSelectors:boolean, paintOrders:number[]}} options */
async function captureHitAreas({
  captureHeight,
  destinations,
  includeSelectors,
  paintOrders,
}) {
  const measured = new Set(
    document.querySelectorAll(
      includeSelectors ? "body, body *" : "[data-sketch-key]",
    ),
  );
  /** @type {Map<Element,{target:string,rects:HitRect[]}>} */
  const anchors = new Map();
  if (destinations.length) {
    for (const anchor of document.querySelectorAll("a[href]:not([download])")) {
      const href = anchor.getAttribute("href")?.trim();
      if (!href || href.startsWith("#") || anchor.closest("[inert]")) continue;
      const url = URL.parse(href, document.baseURI);
      if (
        url?.origin !== window.location.origin ||
        url.username ||
        url.password ||
        url.pathname === window.location.pathname
      )
        continue;
      const matches = destinations.filter(
        ({ source }) => "/" + source === url.pathname,
      );
      if (matches.length !== 1 || !matches[0]) continue;
      anchors.set(anchor, { target: matches[0].id, rects: [] });
      measured.add(anchor);
      // An inline anchor's own line box can miss an image or tile inside it.
      for (const descendant of anchor.querySelectorAll("*"))
        measured.add(descendant);
    }
  }
  const visible = [...measured].filter((el) =>
    el.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
  );
  if (!visible.length) return { elements: [], links: [] };

  // Expand the root to the full-page capture; Chromium still clips scroll containers.
  const intersections =
    await /** @type {Promise<IntersectionObserverEntry[]>} */ (
      new Promise((resolve) => {
        const observer = new IntersectionObserver(
          (entries) => {
            observer.disconnect();
            resolve(entries);
          },
          {
            rootMargin: `0px 0px ${captureHeight}px 0px`,
          },
        );
        for (const element of visible) observer.observe(element);
      })
    );
  /** @param {DOMRectReadOnly} bounds @param {DOMRectReadOnly} clip */
  function rectangle(bounds, clip) {
    const x = Math.max(
      0,
      Math.floor(Math.max(bounds.left, clip.left) + scrollX),
    );
    const y = Math.max(0, Math.floor(Math.max(bounds.top, clip.top) + scrollY));
    const width =
      Math.min(
        innerWidth,
        Math.ceil(Math.min(bounds.right, clip.right) + scrollX),
      ) - x;
    const height =
      Math.min(
        captureHeight,
        Math.ceil(Math.min(bounds.bottom, clip.bottom) + scrollY),
      ) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  }
  /** @type {Map<Element,DOMRectReadOnly>} */
  const boundsByNode = new Map(
    !includeSelectors
      ? []
      : intersections
          .filter(
            (entry) =>
              entry.intersectionRect.width && entry.intersectionRect.height,
          )
          .map((entry) => [entry.target, entry.intersectionRect]),
  );
  if (includeSelectors) {
    const order = new Map(
      Array.from(measured, (el, i) => [el, paintOrders[i] ?? 0]),
    );
    intersections.sort(
      (a, b) => (order.get(a.target) ?? 0) - (order.get(b.target) ?? 0),
    );
  }
  const original = /** @type {Window & {screenSource?:Document}} */ (window)
    .screenSource;
  const validKey = /^[a-zA-Z0-9][-a-zA-Z0-9_]{0,79}$/;
  /** @type {WeakMap<Element,number>} */
  const siblingIndices = new WeakMap();
  /** @param {Element} node @param {Element} parent */
  function siblingIndex(node, parent) {
    if (!siblingIndices.has(node)) {
      const counts = new Map();
      for (const child of parent.children) {
        const type = child.namespaceURI + "/" + child.localName;
        const index = (counts.get(type) ?? 0) + 1;
        counts.set(type, index);
        siblingIndices.set(child, index);
      }
    }
    return siblingIndices.get(node);
  }
  /** @param {Element} el */
  function reference(el) {
    const steps = [];
    let node = el;
    let root = "body";
    let anchor;
    while (true) {
      const key = node.getAttribute("data-sketch-key");
      if (key && validKey.test(key)) {
        const keyed = `[data-sketch-key="${key}"]`;
        if (
          document.querySelectorAll(keyed).length === 1 &&
          original?.querySelectorAll(keyed).length === 1
        ) {
          root = keyed;
          if (node !== el) anchor = key;
          break;
        }
      }
      if (node === document.body) break;
      const tag = node.localName;
      if (!node.parentElement || !/^[a-z][a-z0-9-]*$/.test(tag)) return;
      const index = siblingIndex(node, node.parentElement);
      steps.unshift(`${tag}:nth-of-type(${index})`);
      node = node.parentElement;
    }
    const selector = [root, ...steps].join(" > ");
    if (selector.length > 2048) return;
    const matches = document.querySelectorAll(selector);
    if (
      matches.length === 1 &&
      matches[0] === el &&
      original?.querySelectorAll(selector).length === 1
    )
      return { selector, ...(anchor ? { anchor } : {}) };
    return undefined;
  }
  /** @param {Element} el */
  function visibleText(el) {
    const walker = document.createTreeWalker(el, 4);
    const words = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest("textarea, select, [contenteditable], svg") ||
        !boundsByNode.has(parent)
      )
        continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const clip = boundsByNode.get(parent);
      if (
        clip &&
        [...range.getClientRects()].some((fragment) =>
          rectangle(fragment, clip),
        )
      )
        words.push(node.textContent);
      if (words.join(" ").length >= 256) break;
    }
    return words.join(" ").trim();
  }
  /** @param {Element} el */
  function elementLabel(el) {
    const labelledBy = el
      .getAttribute("aria-labelledby")
      ?.trim()
      .split(/\s+/)
      .map((id) => document.getElementById(id))
      .filter((node) => node && boundsByNode.has(node))
      .map((node) => node && visibleText(node))
      .join(" ");
    const labelNode =
      "labels" in el && /** @type {HTMLInputElement} */ (el).labels?.[0];
    const label =
      el.getAttribute("data-sketch-label") ||
      labelledBy ||
      el.getAttribute("aria-label") ||
      (labelNode && visibleText(labelNode)) ||
      el.getAttribute("alt") ||
      el.getAttribute("title") ||
      (el.namespaceURI === "http://www.w3.org/2000/svg" &&
        el.querySelector(":scope > title")?.textContent) ||
      visibleText(el) ||
      el.localName;
    const normalized = label.replace(/\s+/g, " ").trim() || el.localName;
    const buffer = new Uint8Array(256);
    const { read } = new TextEncoder().encodeInto(normalized, buffer);
    return normalized.slice(0, read);
  }
  /** @param {Element} el */
  function pointerTarget(el) {
    const style = getComputedStyle(el);
    if (style.pointerEvents === "none" || el.closest("[inert]")) return false;
    if (!el.parentElement?.closest("svg")) return true;
    if (!validKey.test(el.getAttribute("data-sketch-key") ?? "")) return false;
    if (
      el instanceof SVGGeometryElement &&
      ["auto", "visiblepainted", "painted"].includes(
        style.pointerEvents.toLowerCase(),
      )
    )
      return (
        style.fill !== "none" ||
        (style.stroke !== "none" && parseFloat(style.strokeWidth) > 0)
      );
    return true;
  }
  /** @type {(HitRect & {id?:string|null,label:string,tag?:string,selector?:string,anchor?:string,role?:string,rects?:HitRect[]})[]} */
  const elements = [];
  const visibleKeys = new Set();
  /** @type {Element[]} */
  const targets = [];
  for (const { target: el, intersectionRect: bounds } of intersections) {
    // Chromium's observer can apply foreignObject x/y twice. Its client
    // rectangle and its SVG parent's observed clip use document coordinates.
    const foreign =
      includeSelectors && el.localName === "foreignObject" && el.parentElement;
    const clip = foreign ? boundsByNode.get(foreign) : bounds;
    if (!clip?.width || !clip.height) continue;
    const rect = rectangle(foreign ? el.getBoundingClientRect() : bounds, clip);
    if (!rect) continue;
    if (
      includeSelectors &&
      document.body.contains(el) &&
      pointerTarget(el) &&
      !el.matches("script,style,link,meta,template,noscript,option,optgroup")
    ) {
      const ref = reference(el);
      const id = el.getAttribute("data-sketch-key");
      if (!ref || (id !== null && (!validKey.test(id) || visibleKeys.has(id))))
        return {
          error:
            "Visible screen elements need uniquely resolvable selectors within 2048 bytes and unique valid authored keys.",
          elements,
          links: [],
        };
      if (id) visibleKeys.add(id);
      const fragments = Array.from(el.getClientRects(), (fragment) =>
        rectangle(fragment, clip),
      ).filter((fragment) => fragment !== null);
      const role = el
        .getAttribute("role")
        ?.trim()
        .split(/\s+/)
        .find((token) => /^[a-z][a-z0-9-]{0,39}$/.test(token));
      targets.push(el);
      elements.push({
        ...rect,
        ...(role ? { role } : {}),
        ...ref,
        ...(id && ref.selector === `[data-sketch-key="${id}"]` ? { id } : {}),
        tag: el.localName.toLowerCase(),
        label: elementLabel(el),
        ...(fragments.length > 1 && fragments.length <= 128
          ? { rects: fragments }
          : {}),
      });
      if (elements.length > 4096)
        return {
          error:
            "A screen supports at most 4096 visible selectable elements per viewport.",
          elements,
          links: [],
        };
    } else if (!includeSelectors && el.hasAttribute("data-sketch-key")) {
      elements.push({
        id: el.getAttribute("data-sketch-key"),
        label: (
          el.getAttribute("data-sketch-label") ||
          el.getAttribute("aria-label") ||
          el.textContent ||
          ""
        ).trim(),
        ...rect,
      });
    }
    const anchor = el.closest("a[href]");
    const link = anchor && anchors.get(anchor);
    if (
      !link ||
      el.closest("[inert]") ||
      getComputedStyle(el).pointerEvents === "none"
    )
      continue;
    for (const fragment of el.getClientRects()) {
      const area = rectangle(fragment, bounds);
      if (area) link.rects.push(area);
    }
  }
  const links = [];
  for (const { target, rects } of anchors.values()) {
    /** @type {HitRect[]} */
    const regions = [];
    for (const rect of rects.sort(
      (a, b) => b.width * b.height - a.width * a.height,
    )) {
      if (
        regions.some(
          (r) =>
            r.x <= rect.x &&
            r.y <= rect.y &&
            r.x + r.width >= rect.x + rect.width &&
            r.y + r.height >= rect.y + rect.height,
        )
      )
        continue;
      regions.push(rect);
      links.push({ target, ...rect });
    }
  }
  if (includeSelectors) {
    // Layout snapshots group pixels into paint layers. Use actual hit stacks
    // wherever separate elements overlap or a negative layer crosses its parent.
    const indexByNode = new Map(targets.map((node, index) => [node, index]));
    const regions = elements
      .flatMap((el, i) => (el.rects ?? [el]).map((rect) => ({ ...rect, i })))
      .sort((a, b) => a.y - b.y);
    const negative = targets.map(
      (node) => Number(getComputedStyle(node).zIndex) < 0,
    );
    /** @type {Map<string,{x:number,y:number}>} */
    const points = new Map();
    let comparisons = 0;
    // Dense overlapping fragments share a bounded probe budget. Unprobed
    // pairs keep Chrome's snapshot order.
    regionPairs: for (const [row, a] of regions.entries()) {
      for (let j = row + 1; j < regions.length; j++) {
        const b = regions[j];
        if (!b || b.y >= a.y + a.height) break;
        if (++comparisons > 2_000_000 || points.size >= 8192) break regionPairs;
        const left = Math.max(a.x, b.x);
        const right = Math.min(a.x + a.width, b.x + b.width);
        if (a.i === b.i || right <= left) continue;
        const first = targets[a.i];
        const second = targets[b.i];
        if (
          !first ||
          !second ||
          (!negative[a.i] &&
            !negative[b.i] &&
            (first.contains(second) || second.contains(first)))
        )
          continue;
        const x = (left + right) / 2;
        const y = (b.y + Math.min(a.y + a.height, b.y + b.height)) / 2;
        points.set(x + "," + y, { x, y });
      }
    }
    if (points.size) {
      const incoming = elements.map(
        () => new Set(/** @type {number[]} */ ([])),
      );
      const outgoing = elements.map(
        () => new Set(/** @type {number[]} */ ([])),
      );
      const initialScroll = {
        left: scrollX,
        top: scrollY,
        behavior: /** @type {const} */ ("instant"),
      };
      for (const { x, y } of [...points.values()].sort((a, b) => a.y - b.y)) {
        if (y < scrollY || y >= scrollY + innerHeight)
          window.scrollTo({ ...initialScroll, top: Math.floor(y) });
        if (y < scrollY || y >= scrollY + innerHeight) continue;
        let above;
        for (const node of document.elementsFromPoint(
          x - scrollX,
          y - scrollY,
        )) {
          const index = indexByNode.get(node);
          if (index === undefined || index === above) continue;
          const element = elements[index];
          if (
            !element ||
            !(element.rects ?? [element]).some(
              (r) =>
                r.x <= x && x < r.x + r.width && r.y <= y && y < r.y + r.height,
            )
          )
            continue;
          if (above !== undefined) {
            incoming[above]?.add(index);
            outgoing[index]?.add(above);
          }
          above = index;
        }
      }
      window.scrollTo(initialScroll);
      const remaining = new Set(elements.keys());
      const ordered = [];
      while (remaining.size) {
        // Retain Chrome's coarse paint order for unrelated targets and for
        // geometries whose sampled stacks admit no single rectangle ordering.
        let next;
        for (const index of remaining) {
          if (!incoming[index]?.size) {
            next = index;
            break;
          }
        }
        next ??= remaining.values().next().value;
        if (next === undefined) break;
        remaining.delete(next);
        const element = elements[next];
        if (element) ordered.push(element);
        for (const above of outgoing[next] ?? []) incoming[above]?.delete(next);
      }
      return { elements: ordered, links };
    }
  }
  return { elements, links };
}

// Resolve the layout snapshot's backend IDs to the light DOM elements in query order.
/** @param {import("playwright-core").CDPSession} session */
async function readPaintOrders(session) {
  const { root } = await session.send("DOM.getDocument");
  const { nodeIds } = await session.send("DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector: "body, body *",
  });
  const { documents } = await session.send("DOMSnapshot.captureSnapshot", {
    computedStyles: [],
    includePaintOrder: true,
  });
  const snapshot = documents[0];
  if (!snapshot?.nodes.backendNodeId || !snapshot.layout.paintOrders)
    throw new SketchError("Chrome could not read the screen's paint order.");
  const { layout, nodes } = snapshot;
  const ids = /** @type {number[]} */ (
    layout.nodeIndex.map((index) => nodes.backendNodeId?.[index])
  );
  const { nodeIds: painted } = await session.send(
    "DOM.pushNodesByBackendIdsToFrontend",
    { backendNodeIds: ids },
  );
  const order = new Map(
    painted.map((id, i) => [id, layout.paintOrders?.[i] ?? 0]),
  );
  return nodeIds.map((id) => order.get(id) ?? 0);
}

/** @param {ReturnType<typeof loadSources>} sources @param {string} planSource @param {import("./review-theme.js").CaptureTheme} [theme] @param {typeof fetch} [publicFetch] @param {boolean} [includeLinks] @param {boolean} [includeSelectors] */
export async function captureBoard(
  { board, files },
  planSource,
  theme,
  publicFetch,
  includeLinks = false,
  includeSelectors = false,
) {
  try {
    JSON.parse(planSource);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new SketchError(
      "The working Foundation Plan must contain valid JSON.",
    );
  }
  const { chromium, errors } = await import("playwright-core");
  let browser;
  let screenViewport = "";
  let operation = "opening the screen";
  try {
    browser = await chromium
      .launch({
        channel: "chrome",
        ...(process.env.FIRSTDRAFT_CHROME_PATH
          ? { executablePath: process.env.FIRSTDRAFT_CHROME_PATH }
          : {}),
      })
      .catch(() => {
        throw new SketchError(
          "Chrome could not launch. Install Chrome or set FIRSTDRAFT_CHROME_PATH to its executable.",
        );
      });
    const context = await browser.newContext({
      deviceScaleFactor: 1,
      colorScheme: "light",
      locale: "en-US",
      timezoneId: "UTC",
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const fonts = theme && (await captureFonts(theme, publicFetch));
    /** @type {unknown} */
    let fontError;
    const blocked = new Set();
    let malformedPath = false;
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      let name;
      try {
        name = decodeURIComponent(url.pathname.slice(1));
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        malformedPath = true;
        await route.abort();
        return;
      }
      if (
        fonts &&
        url.origin === "https://theme.invalid" &&
        !url.search &&
        route.request().method() === "GET"
      ) {
        let body;
        try {
          body =
            fonts.sheets.get(url.pathname) ?? (await fonts.file(url.pathname));
        } catch (error) {
          fontError = error;
        }
        if (body) {
          await route.fulfill({
            body,
            contentType: url.pathname.endsWith(".css")
              ? "text/css"
              : url.pathname.endsWith(".woff2")
                ? "font/woff2"
                : "font/woff",
            headers: {
              "Access-Control-Allow-Origin": "https://sketch.invalid",
            },
          });
          return;
        }
      }
      const body =
        url.origin === "https://sketch.invalid" && name !== "board.json"
          ? files.get(name)
          : undefined;
      if (!body) {
        blocked.add(url.origin);
        await route.abort();
        return;
      }
      await route.fulfill({
        body,
        contentType: media.get(path.extname(name)),
        headers: {
          "Content-Security-Policy": `default-src 'none'; style-src 'self' 'unsafe-inline' ${fonts ? "https://theme.invalid" : ""}; img-src 'self' data:; font-src 'self' ${fonts ? "https://theme.invalid" : ""}; base-uri 'none'; frame-src 'none'`,
        },
      });
    });
    const page = await context.newPage();
    const session = includeSelectors && (await context.newCDPSession(page));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", () => {
        /** @type {Window & {sketchAssetBlocked?: boolean}} */ (
          window
        ).sketchAssetBlocked = true;
      });
    });
    async function checkAssets() {
      if (fontError) throw fontError;
      if (malformedPath)
        throw new SketchError(
          "An asset URL has invalid percent encoding. Correct the path in the screen or its stylesheet.",
        );
      if (
        blocked.size ||
        (await page.evaluate(
          () =>
            /** @type {Window & {sketchAssetBlocked?: boolean}} */ (window)
              .sketchAssetBlocked,
        ))
      )
        throw new SketchError(
          "A screen requested an undeclared or external asset. List eligible local assets in board.json.",
        );
    }
    const thumbnail = await context.newPage();
    const screens = [];
    for (const screen of board.screens) {
      /** @param {number} width @param {number} height */
      async function capture(width, height) {
        screenViewport = `${screen.id} (${width} × ${height})`;
        operation = "opening the screen";
        await page.setViewportSize({ width, height });
        await page.goto("https://sketch.invalid/" + screen.source, {
          waitUntil: "load",
        });
        if (theme && fonts) {
          for (const name of fonts.sheets.keys())
            await page.addStyleTag({ url: "https://theme.invalid" + name });
          if (theme.stylesheet)
            await page.addStyleTag({ content: theme.stylesheet });
        }
        if (includeSelectors)
          await page.evaluate(() => {
            /** @type {Window & {screenSource?:Document}} */ (
              window
            ).screenSource = /** @type {Document} */ (document.cloneNode(true));
          });
        const bindingError = await page.evaluate(bindPlanValues, planSource);
        if (bindingError) throw new SketchError(bindingError);
        await checkAssets();
        operation = "loading the screen’s images and fonts";
        const readiness = await page.waitForFunction(
          async () => {
            for (const image of document.images) image.loading = "eager";
            await document.fonts.ready;
            if ([...document.fonts].some((font) => font.status === "error"))
              return "invalid-font";
            try {
              await Promise.all(
                Array.from(document.images)
                  .filter(
                    (image) =>
                      image.checkVisibility() &&
                      (image.currentSrc ||
                        image.getAttribute("src") ||
                        image.getAttribute("srcset")),
                  )
                  .map((image) => image.decode()),
              );
            } catch (error) {
              if (
                error instanceof DOMException &&
                error.name === "EncodingError"
              )
                return "invalid-image";
              throw error;
            }
            return "ready";
          },
          undefined,
          { timeout: 15000 },
        );
        await checkAssets();
        const status = await readiness.jsonValue();
        if (status === "invalid-font")
          throw new SketchError(
            "Chrome could not decode a selected font. Check its declared source.",
          );
        if (status === "invalid-image")
          throw new SketchError(
            "Chrome could not decode a visible image. Check that its declared source is a valid image file.",
          );
        await page.evaluate(() => {
          for (const animation of document.getAnimations()) {
            if (animation.effect?.getComputedTiming().endTime === Infinity)
              animation.cancel();
            else animation.finish();
          }
        });
        const fullPage = await page.evaluate(() => {
          const { body, documentElement: root } = document;
          // Chrome captures blank pixels below a viewport-height scrolling body.
          // Let the document scroll for capture while leaving inner panels clipped.
          if (
            body.scrollHeight > root.scrollHeight &&
            ["auto", "scroll"].includes(getComputedStyle(body).overflowY)
          ) {
            body.style.setProperty("overflow-y", "visible", "important");
            body.style.setProperty("overflow-x", "clip", "important");
          }
          return {
            width: Math.max(
              body.scrollWidth,
              root.scrollWidth,
              body.offsetWidth,
              root.offsetWidth,
              body.clientWidth,
              root.clientWidth,
            ),
            height: Math.max(
              body.scrollHeight,
              root.scrollHeight,
              body.offsetHeight,
              root.offsetHeight,
              body.clientHeight,
              root.clientHeight,
            ),
          };
        });
        const content_height = fullPage.height;
        if (content_height > 8192 || fullPage.width > width)
          throw new SketchError(
            "Screen exceeds its viewport width or 8192px maximum height.",
          );
        const { elements, links, error } = await page.evaluate(
          captureHitAreas,
          {
            captureHeight: content_height,
            paintOrders: session ? await readPaintOrders(session) : [],
            includeSelectors,
            destinations: includeLinks
              ? board.screens.map(({ id, source }) => ({ id, source }))
              : [],
          },
        );
        if (error) throw new SketchError(error);
        if (links.length > 512)
          throw new SketchError(
            "A screen supports at most 512 visible links per viewport.",
          );
        if (
          !includeSelectors &&
          (elements.length > 512 ||
            new Set(elements.map((element) => element.id)).size !==
              elements.length ||
            elements.some(
              (element) =>
                !element.id ||
                !stableKey.test(element.id) ||
                !element.label ||
                element.label.includes("\0") ||
                Buffer.byteLength(element.label) > 256,
            ))
        )
          throw new SketchError(
            "Visible screen elements need unique keys and labels of at most 256 bytes.",
          );
        operation = "rasterizing the screen";
        const png = await page.screenshot({ fullPage: true, timeout: 15000 });
        if (
          png.readUInt32BE(16) !== width ||
          png.readUInt32BE(20) !== content_height
        )
          throw new SketchError(
            "The page dimensions changed during capture. Keep the root layout stable while its images load.",
          );
        await checkAssets();
        const thumbWidth = Math.min(width, 480);
        await thumbnail.setViewportSize({
          width: thumbWidth,
          height: Math.ceil((content_height * thumbWidth) / width),
        });
        await thumbnail.setContent(
          `<style>*{margin:0}img{display:block;width:100%}</style><img src="data:image/png;base64,${png.toString("base64")}">`,
        );
        const thumb = await thumbnail.screenshot({ timeout: 15000 });
        return {
          width,
          height,
          content_height,
          elements,
          ...(includeLinks ? { links } : {}),
          png_base64: png.toString("base64"),
          thumbnail_base64: thumb.toString("base64"),
        };
      }
      const { source, id, name, sample_keys, plan_subjects } = screen;
      const metadata = { id, name, sample_keys, plan_subjects };
      screens.push({
        ...metadata,
        source_sha256: digest(/** @type {Buffer} */ (files.get(source))),
        desktop: await capture(1280, 800),
        mobile: await capture(390, 844),
      });
    }
    return {
      version: includeSelectors ? 3 : includeLinks ? 2 : 1,
      plan_sha256: digest(planSource),
      screens,
    };
  } catch (error) {
    if (error instanceof SketchError && screenViewport)
      throw new SketchError(
        `${screenViewport}: ${error.message}`,
        error.status,
        error.response,
      );
    if (error instanceof errors.TimeoutError && screenViewport)
      throw new SketchError(
        `${screenViewport}: Chrome timed out while ${operation}.`,
      );
    throw error;
  } finally {
    await browser?.close();
  }
}
