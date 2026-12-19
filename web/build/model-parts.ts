import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { Plugin } from "vite";

// What the viewer of models needs from the build, so that it works under the policy of the pages,
// which allows only files of Satchel and no code or style that comes as text (spec §11, AC-U96).

const PACKAGES = new URL("../../node_modules/", import.meta.url);
const LIBRARIES = "three/examples/jsm/libs/";
/** The names that the loaders of three ask for. */
const DECODERS = [
  "draco/gltf/draco_decoder.wasm",
  "draco/gltf/draco_wasm_wrapper.js",
  "basis/basis_transcoder.js",
  "basis/basis_transcoder.wasm",
] as const;
const VIEWER_TEMPLATE = "/@google/model-viewer/lib/template.js";

const readPackageFile = (path: string): Promise<Buffer> => readFile(new URL(path, PACKAGES));

/** The files that the build rewrites, as they were when somebody read what it takes out of them. */
const KNOWN_FILES = {
  "basis_transcoder.js": "8478b5b6d6b74e7d3082b89f6417321d8d1dc0307f2b30d4484bb11b441696a1",
  "template.js": "d7e423769ad8bc3e5010c57afe621db24545a74ff1404b61a7e8195d8e2f112c",
} as const;

/**
 * What is put in place does the same as what was there, which only holds for that text. So every
 * change of the file stops the build, until somebody compares both and writes down the new hash.
 */
function assertKnown(name: keyof typeof KNOWN_FILES, text: string): void {
  const hash = createHash("sha256").update(text).digest("hex");
  if (hash === KNOWN_FILES[name]) return;
  throw new Error(
    `${name} is not the file that the build knows. Compare what is replaced in it, and then write its hash into model-parts.ts: ${hash}`,
  );
}

/** Another version of a package may be written in another way, and then the build has to stop. */
function replaceOnce(text: string, part: string, replacement: string): string {
  if (text.split(part).length !== 2) {
    throw new Error(`This is expected once, and is not there once any more: ${part.slice(0, 80)}`);
  }
  return text.replace(part, () => replacement);
}

const INVOKER_FROM_TEXT =
  "let[args,invokerFnBody]=createJsInvoker(argTypes,isClassMethodFunc,returns,isAsync);args.push(invokerFnBody);var invokerFn=newFunc(Function,args)(...closureArgs);";
const INVOKER = `
var invokerFn=function(...given){
  if(given.length!==argCount-2){throwBindingError("function "+humanName+" called with "+given.length+" arguments, expected "+(argCount-2))}
  var destructors=needsDestructorStack?[]:null;
  var wired=[];
  if(isClassMethodFunc){wired.push(argTypes[1]["toWireType"](destructors,this))}
  for(var i=0;i<argCount-2;++i){wired.push(argTypes[i+2]["toWireType"](destructors,given[i]))}
  var rv=cppInvokerFunc(cppTargetFunc,...wired);
  if(needsDestructorStack){runDestructors(destructors)}
  else{
    var first=isClassMethodFunc?1:2;
    for(var i=first;i<argCount;++i){
      if(argTypes[i].destructorFunction!==null){argTypes[i].destructorFunction(wired[i-first])}
    }
  }
  if(returns){return argTypes[0]["fromWireType"](rv)}
};`;

const CALLER_START = "var functionBody=`return function (obj, func, destructorsRef, args) {\\n`;";
const CALLER_END = "var invokerFunction=newFunc(Function,params)(...args);";
const CALLER = `
var invokerFunction=function(obj,func,destructorsRef,args){
  var offset=0;
  var values=types.map(type=>{
    var value=type["readValueFromPointer"](args+offset);
    offset+=type["argPackAdvance"];
    return value;
  });
  var rv=kind===1?new func(...values):kind===0?func.call(obj,...values):func.call(...values);
  if(!retType.isVoid){return emval_returnValue(retType,destructorsRef,rv)}
};`;

/**
 * The transcoder writes two small functions as text and runs that, which the policy forbids. This
 * gives it the same two as code, as its own compiler does when it is told to.
 */
export function withoutCodeAsText(transcoder: string): string {
  assertKnown("basis_transcoder.js", transcoder);
  const withInvoker = replaceOnce(transcoder, INVOKER_FROM_TEXT, INVOKER);
  const start = withInvoker.indexOf(CALLER_START);
  const end = withInvoker.indexOf(CALLER_END, start);
  if (start === -1 || end === -1) throw new Error("The transcoder calls methods in another way.");
  const callerAsText = withInvoker.slice(start, end + CALLER_END.length);
  return replaceOnce(withInvoker, callerAsText, CALLER);
}

const ADOPT = `const { elementStyles } = shadowRoot.host.constructor;
    if (!elementStyles.includes(sheet)) elementStyles.push(sheet);`;

/**
 * The viewer has its style in its template, where the policy blocks it. As a sheet it may be, among
 * those of its class. A sheet that is given to one viewer alone is lost, because Lit puts those of
 * the class in its place when the viewer comes into the page.
 */
export function withStyleSheet(template: string): string {
  assertKnown("template.js", template);
  const style = /<style>([^`$\\]*)<\/style>/.exec(template);
  if (style === null) throw new Error("The template of the viewer has no plain style any more.");
  const [element, rules] = style;
  const render = "render(templateResult, shadowRoot);";
  const withoutElement = replaceOnce(template, element, "");
  return `const sheet = new CSSStyleSheet();
sheet.replaceSync(${JSON.stringify(rules)});
${replaceOnce(withoutElement, render, `${render}\n    ${ADOPT}`)}`;
}

async function readDecoder(path: (typeof DECODERS)[number]): Promise<Buffer> {
  const content = await readPackageFile(`${LIBRARIES}${path}`);
  if (path !== "basis/basis_transcoder.js") return content;
  return Buffer.from(withoutCodeAsText(content.toString("utf8")));
}

/** The decoders are no packages of their own, so the list of Vite does not have their licenses. */
async function describeLicenses(): Promise<string> {
  const apache = await readPackageFile("@google/model-viewer/LICENSE");
  const mit = (await readPackageFile("three/LICENSE")).toString("utf8");
  const [, permission] = /^Copyright.*$([\s\S]*)/m.exec(mit) ?? [];
  if (permission === undefined) throw new Error("The license of three has another form.");
  // Three holds a copy of the code, but not of this text.
  const zstandard = await readFile(new URL("zstandard-license.txt", import.meta.url), "utf8");
  return `What unpacks the models

meshoptimizer, https://github.com/zeux/meshoptimizer
The MIT License
Copyright (C) 2016-2025, by Arseny Kapoulkine
${permission.trim()}

ktx-parse, https://github.com/donmccurdy/KTX-Parse
zstddec, https://github.com/donmccurdy/zstddec
The MIT License
Copyright (c) 2020 Don McCurdy
${permission.trim()}

zstddec holds a part of Zstandard, which has this license.

${zstandard}

Draco, https://github.com/google/draco
Basis Universal, https://github.com/BinomialLLC/basis_universal
Satchel changed basis_transcoder.js, so that it runs without code that is made from text.
Both have this license.

${apache}`;
}

/** Puts the decoders into the build, and makes the viewer fit the policy of the pages. */
export async function modelParts(): Promise<Plugin> {
  const files = await Promise.all(
    DECODERS.map(async (path) => ({
      name: path.slice(path.lastIndexOf("/") + 1),
      source: await readDecoder(path),
    })),
  );
  const hash = createHash("sha256");
  for (const { source } of files) hash.update(source);
  // A browser keeps them for a year, so other ones need another address.
  const folder = `assets/decoders-${hash.digest("hex").slice(0, 8)}`;
  let hasStyle = false;
  return {
    name: "satchel-model-parts",
    config: () => ({ define: { DECODERS_PATH: JSON.stringify(`/${folder}/`) } }),
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith(VIEWER_TEMPLATE)) return null;
      hasStyle = true;
      return { code: withStyleSheet(code), map: null };
    },
    async generateBundle() {
      if (!hasStyle) this.error(`${fileURLToPath(PACKAGES)} has no template of the viewer.`);
      const licenses = { name: "licenses.txt", source: await describeLicenses() };
      for (const { name, source } of [...files, licenses]) {
        this.emitFile({ type: "asset", fileName: `${folder}/${name}`, source });
      }
    },
  };
}
