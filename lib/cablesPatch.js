/**
 * cables.gl patch loader for React/Next.js, adapted from cables-gl/cables_react.
 *
 * MIT License
 * Copyright (c) cables-gl (https://github.com/cables-gl/cables_react)
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

let scriptLoadPromise = null;

/**
 * Checks whether the exported single-JS cables patch exists at patchDir/js/patch.js
 * and loads it once into window.CABLES.
 */
export async function loadCablesScript(patchDir = "/patch/") {
  if (typeof window === "undefined") {
    throw new Error("cables.gl requires a browser environment");
  }

  const base = patchDir.endsWith("/") ? patchDir : `${patchDir}/`;
  const scriptSrc = `${base}js/patch.js`;

  if (window.CABLES && window.CABLES.Patch && window.CABLES.exportedPatch) {
    return window.CABLES;
  }

  if (scriptLoadPromise) return scriptLoadPromise;

  scriptLoadPromise = (async () => {
    const headRes = await fetch(scriptSrc, { method: "HEAD", cache: "no-cache" });
    if (!headRes.ok) {
      scriptLoadPromise = null;
      throw new Error(`Patch not found at ${scriptSrc} (${headRes.status})`);
    }

    await new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[data-cables-patch="${scriptSrc}"]`);
      if (existing && window.CABLES && window.CABLES.Patch) {
        resolve();
        return;
      }

      const script = document.createElement("script");
      script.src = scriptSrc;
      script.async = true;
      script.dataset.cablesPatch = scriptSrc;

      const onLoaded = () => {
        document.removeEventListener("CABLES.jsLoaded", onLoaded);
        resolve();
      };
      document.addEventListener("CABLES.jsLoaded", onLoaded);

      script.onload = () => {
        if (window.CABLES && window.CABLES.Patch) {
          document.removeEventListener("CABLES.jsLoaded", onLoaded);
          resolve();
        }
      };
      script.onerror = () => {
        document.removeEventListener("CABLES.jsLoaded", onLoaded);
        script.remove();
        scriptLoadPromise = null;
        reject(new Error(`Failed to load ${scriptSrc}`));
      };

      document.body.appendChild(script);
    });

    if (!window.CABLES || !window.CABLES.Patch || !window.CABLES.exportedPatch) {
      scriptLoadPromise = null;
      throw new Error("CABLES.exportedPatch not present after loading patch.js");
    }

    return window.CABLES;
  })();

  return scriptLoadPromise;
}

/**
 * Instantiates an exported cables.gl patch onto a target canvas element.
 */
export function createCablesPatch({
  glCanvas,
  patchDir = "/patch/",
  variables = {},
  onPatchLoaded,
  onFinishedLoading,
  onError,
}) {
  const CABLES = window.CABLES;
  if (!CABLES || !CABLES.Patch || !CABLES.exportedPatch) {
    throw new Error("CABLES runtime not loaded");
  }

  const base = patchDir.endsWith("/") ? patchDir : `${patchDir}/`;

  return new CABLES.Patch({
    patch: CABLES.exportedPatch,
    prefixAssetPath: base,
    glCanvas,
    glCanvasResizeToWindow: true,
    variables,
    onPatchLoaded,
    onFinishedLoading,
    onError,
  });
}
