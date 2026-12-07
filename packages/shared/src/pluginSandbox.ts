import {
  PLUGIN_ASSET_MAX_BYTES,
  type PluginPlacement,
  type PluginStateBlob,
} from "@t3tools/contracts";

import { injectMcpAppCsp, injectMcpAppDocumentBootstrap } from "./mcpApp.ts";
import type { HtmlRenderTheme } from "./htmlRender.ts";

const PLUGIN_BRIDGE_PROTOCOL_VERSION = 1 as const;
export const PLUGIN_STATUS_TEXT_MAX_CHARS = 24;

export type PluginStatusTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface PluginRuntimeStatus {
  readonly text: string;
  readonly until?: number | undefined;
  readonly tone?: PluginStatusTone | undefined;
}

export type PluginBridgeSetStateResponse =
  | { readonly ok: true; readonly revision: number }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly state: PluginStateBlob;
      readonly revision: number;
    }
  | { readonly ok: false; readonly error: string };

export type PluginBridgeAssetResponse =
  | {
      readonly ok: true;
      readonly assetId: string;
      readonly url: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    }
  | { readonly ok: true; readonly deleted: boolean }
  | { readonly ok: false; readonly error: string };

export type PluginBridgeInboundMessage =
  | { readonly t3Plugin: 1; readonly type: "ready" }
  | {
      readonly t3Plugin: 1;
      readonly type: "setState";
      readonly id: string;
      readonly patch?: Readonly<Record<string, unknown>> | undefined;
      readonly deleteKeys?: ReadonlyArray<string> | undefined;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "toast";
      readonly title: string;
      readonly description?: string | undefined;
      readonly toastType?: "info" | "success" | "warning" | "error" | undefined;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "status";
      readonly status: PluginRuntimeStatus | null;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "error";
      readonly message: string;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "keydown";
      readonly key: string;
      readonly code: string;
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
      readonly shiftKey: boolean;
      readonly altKey: boolean;
    }
  | { readonly t3Plugin: 1; readonly type: "heartbeatAck"; readonly id: string }
  | {
      readonly t3Plugin: 1;
      readonly type: "wheel";
      readonly deltaY: number;
      readonly deltaMode: number;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "saveAsset";
      readonly id: string;
      readonly mimeType: string;
      readonly name?: string | undefined;
      readonly data: ArrayBuffer;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "getAssetUrl";
      readonly id: string;
      readonly assetId: string;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "deleteAsset";
      readonly id: string;
      readonly assetId: string;
    };

export type PluginBridgeOutboundMessage =
  | {
      readonly t3Plugin: 1;
      readonly type: "state";
      readonly state: PluginStateBlob;
      readonly stateRevision: number;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "theme";
      readonly theme: HtmlRenderTheme;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "setStateResult";
      readonly id: string;
      readonly result: PluginBridgeSetStateResponse;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "assetResult";
      readonly id: string;
      readonly result: PluginBridgeAssetResponse;
    }
  | {
      readonly t3Plugin: 1;
      readonly type: "heartbeat";
      readonly id: string;
    };

export interface ComposePluginDocumentInput {
  readonly html: string;
  readonly proofNonce: string;
  readonly initialState: PluginStateBlob;
  readonly stateRevision: number;
  readonly placement: PluginPlacement;
  readonly theme: HtmlRenderTheme;
  readonly assetOriginPrefix?: string | undefined;
}

const INLINE_JSON_ESCAPE_PATTERN = /[<>&\u2028\u2029]/g;
const INLINE_JSON_ESCAPES: Readonly<Record<string, string>> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};
const LEADING_DOCTYPE_PATTERN = /^\s*<!doctype[^>]*>/i;
const CSS_VAR_NAME_PATTERN = /^--[a-z0-9-]+$/i;
const CSS_VAR_UNSAFE_PATTERN = /[;{}<>]/g;
const ASSET_ORIGIN_PREFIX_PATTERN = /^https?:\/\/[^/\s]+\/api\/assets\/$/i;

function safeInlineJson(value: unknown): string {
  const json = JSON.stringify(value);
  return json.replace(INLINE_JSON_ESCAPE_PATTERN, (ch) => INLINE_JSON_ESCAPES[ch] ?? ch);
}

function stripLeadingBomAndDoctype(html: string): string {
  const start = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  // Doctypes sit at the start of the document; scan a bounded prefix to avoid copying 256 KiB HTML.
  const head = html.slice(start, start + 512);
  const match = LEADING_DOCTYPE_PATTERN.exec(head);
  if (match) {
    return html.slice(start + match[0].length);
  }
  return start === 0 ? html : html.slice(start);
}

export function buildPluginThemeCss(theme: HtmlRenderTheme): string {
  let declarations = "";
  for (const [name, value] of Object.entries(theme.variables)) {
    if (CSS_VAR_NAME_PATTERN.test(name)) {
      declarations += `${name}:${String(value).replace(CSS_VAR_UNSAFE_PATTERN, "")};`;
    }
  }
  return (
    `:root{color-scheme:${theme.appearance === "light" ? "light" : "dark"};${declarations}}` +
    "html,body{margin:0;background:var(--background);color:var(--foreground);font-family:var(--font-sans);-webkit-font-smoothing:antialiased;}"
  );
}

function buildPluginSdkScript(input: {
  readonly initialState: PluginStateBlob;
  readonly stateRevision: number;
  readonly placement: PluginPlacement;
  readonly theme: HtmlRenderTheme;
}): string {
  return `<script>(function(){
var state=${safeInlineJson(input.initialState)};
var revision=${safeInlineJson(input.stateRevision)};
var placement=${safeInlineJson(input.placement)};
var theme=${safeInlineJson(input.theme)};
var themeStyleEl=document.getElementById("t3-plugin-theme");
var nextReqId=0;
var pending=Object.create(null);
var stateListeners=[];
var themeListeners=[];
var host=window.parent;

function clone(value){
  if(value===undefined||value===null||typeof value!=="object")return value;
  if(typeof structuredClone==="function"){
    try{return structuredClone(value);}catch(e){}
  }
  try{return JSON.parse(JSON.stringify(value));}catch(e){return value;}
}

function buildCss(nextTheme){
  if(!nextTheme||typeof nextTheme!=="object"||!nextTheme.variables||typeof nextTheme.variables!=="object")return "";
  var css=":root{color-scheme:"+(nextTheme.appearance==="light"?"light":"dark")+";";
  for(var k in nextTheme.variables){
    if(/^--[a-z0-9-]+$/i.test(k))css+=k+":"+String(nextTheme.variables[k]).replace(/[;{}<>]/g,"")+";";
  }
  return css+"}html,body{margin:0;background:var(--background);color:var(--foreground);font-family:var(--font-sans);-webkit-font-smoothing:antialiased;}";
}

function applyTheme(nextTheme){
  if(!nextTheme||typeof nextTheme!=="object")return;
  theme=clone(nextTheme);
  window.addEventListener("wheel",function(event){
  if(!event||typeof event.deltaY!=="number"||!Number.isFinite(event.deltaY)||event.deltaY===0)return;
  var deltaY=event.deltaY;
  var root=document.scrollingElement||document.documentElement;
  var el=event.target;
  if(el&&el.nodeType!==1)el=el.parentElement;
  while(el){
    var oy=window.getComputedStyle?window.getComputedStyle(el).overflowY:"";
    var scrollable=oy==="auto"||oy==="scroll"||(el===root&&oy!=="hidden"&&oy!=="clip");
    if(scrollable&&el.scrollHeight>el.clientHeight){
      if(deltaY<0&&el.scrollTop>0)return;
      if(deltaY>0&&el.scrollTop+el.clientHeight<el.scrollHeight-1)return;
    }
    if(el===root)break;
    el=el.parentElement;
  }
  host.postMessage({t3Plugin:1,type:"wheel",deltaY:deltaY,deltaMode:event.deltaMode===1||event.deltaMode===2?event.deltaMode:0},"*");
},{passive:true});

document.documentElement.classList.toggle("dark",theme.appearance==="dark");
  if(themeStyleEl)themeStyleEl.textContent=buildCss(theme);
  for(var i=0;i<themeListeners.length;i++){
    try{themeListeners[i](clone(theme));}catch(e){reportError(e);}
  }
}

function applyCommittedState(nextState,nextRevision){
  if(!nextState||typeof nextState!=="object"||Array.isArray(nextState))return;
  state=clone(nextState);
  if(typeof nextRevision==="number")revision=nextRevision;
  for(var i=0;i<stateListeners.length;i++){
    try{stateListeners[i](clone(state),revision);}catch(e){reportError(e);}
  }
}

function formatError(value){
  if(value instanceof Error)return value.message||value.name||"Error";
  if(typeof value==="string")return value;
  try{return JSON.stringify(value);}catch(e){return String(value);}
}

function reportError(err){
  host.postMessage({t3Plugin:1,type:"error",message:formatError(err)},"*");
}

window.addEventListener("error",function(event){
  var msg=event.message||(event.error?formatError(event.error):"Uncaught error");
  if(typeof event.lineno==="number"&&event.lineno>0)msg+=" (line "+event.lineno+")";
  host.postMessage({t3Plugin:1,type:"error",message:msg},"*");
});

window.addEventListener("unhandledrejection",function(event){
  host.postMessage({t3Plugin:1,type:"error",message:formatError(event.reason)},"*");
});

window.addEventListener("message",function(event){
  if(event.source!==host)return;
  var data=event.data;
  if(!data||data.t3Plugin!==1)return;
  if(data.type==="state"){
    applyCommittedState(data.state,data.stateRevision);
    return;
  }
  if(data.type==="theme"){
    applyTheme(data.theme);
    return;
  }
  if(data.type==="heartbeat"&&typeof data.id==="string"){
    host.postMessage({t3Plugin:1,type:"heartbeatAck",id:data.id},"*");
    return;
  }
  if(data.type==="setStateResult"&&typeof data.id==="string"){
    var entry=pending[data.id];
    if(!entry)return;
    delete pending[data.id];
    var result=data.result;
    if(result&&result.ok===false&&result.conflict===true){
      applyCommittedState(result.state,result.revision);
    }else if(result&&result.ok===true){
      if(typeof result.revision==="number")revision=result.revision;
      if(entry.optimistic){
        var merged=Object.assign({},state||{},entry.patch||{});
        if(entry.deleteKeys){
          for(var i=0;i<entry.deleteKeys.length;i++)delete merged[entry.deleteKeys[i]];
        }
        state=merged;
      }
    }
    entry.resolve(clone(result));
    return;
  }
  if(data.type==="assetResult"&&typeof data.id==="string"){
    var assetEntry=pending[data.id];
    if(!assetEntry)return;
    delete pending[data.id];
    assetEntry.resolve(clone(data.result));
  }
});

window.addEventListener("pagehide",function(event){
  if(!event.isTrusted)return;
  for(var id in pending){
    var entry=pending[id];
    delete pending[id];
    entry.resolve({ok:false,error:"Plugin frame unloaded."});
  }
},true);

window.addEventListener("keydown",function(event){
  if(!event.isTrusted||event.isComposing||event.repeat)return;
  var lower=typeof event.key==="string"?event.key.toLowerCase():"";
  var isEsc=event.key==="Escape"&&!document.fullscreenElement&&!document.querySelector(":modal");
  var isModKB=(event.metaKey||event.ctrlKey)&&!event.altKey&&(lower==="k"||lower==="b");
  if(!isEsc&&!isModKB)return;
  var forward=function(bubbled){
    window.removeEventListener("keydown",forward);
    if(bubbled!==event||event.defaultPrevented||event.cancelBubble)return;
    if(isModKB)event.preventDefault();
    host.postMessage({
      t3Plugin:1,
      type:"keydown",
      key:event.key,
      code:event.code||"",
      metaKey:Boolean(event.metaKey),
      ctrlKey:Boolean(event.ctrlKey),
      shiftKey:Boolean(event.shiftKey),
      altKey:Boolean(event.altKey)
    },"*");
  };
  window.addEventListener("keydown",forward);
  setTimeout(function(){window.removeEventListener("keydown",forward);});
},true);

window.addEventListener("wheel",function(event){
  if(!event||typeof event.deltaY!=="number"||!Number.isFinite(event.deltaY)||event.deltaY===0)return;
  var deltaY=event.deltaY;
  var root=document.scrollingElement||document.documentElement;
  var el=event.target;
  if(el&&el.nodeType!==1)el=el.parentElement;
  while(el){
    var oy=window.getComputedStyle?window.getComputedStyle(el).overflowY:"";
    var scrollable=oy==="auto"||oy==="scroll"||(el===root&&oy!=="hidden"&&oy!=="clip");
    if(scrollable&&el.scrollHeight>el.clientHeight){
      if(deltaY<0&&el.scrollTop>0)return;
      if(deltaY>0&&el.scrollTop+el.clientHeight<el.scrollHeight-1)return;
    }
    if(el===root)break;
    el=el.parentElement;
  }
  host.postMessage({t3Plugin:1,type:"wheel",deltaY:deltaY,deltaMode:event.deltaMode===1||event.deltaMode===2?event.deltaMode:0},"*");
},{passive:true});

document.documentElement.classList.toggle("dark",theme.appearance==="dark");

function sendStateRequest(payload){
  return new Promise(function(resolve){
    var id="req-"+(++nextReqId);
    pending[id]={resolve:resolve,optimistic:true,patch:payload.patch,deleteKeys:payload.deleteKeys};
    host.postMessage(Object.assign({t3Plugin:1,type:"setState",id:id},payload),"*");
  });
}

var api={
  getState:function(key){
    if(key===undefined)return clone(state||{});
    return state&&Object.prototype.hasOwnProperty.call(state,key)?clone(state[key]):undefined;
  },
  setState:function(keyOrPatch,value){
    var patch=null;
    if(typeof keyOrPatch==="string"){
      if(value===undefined)return sendStateRequest({deleteKeys:[keyOrPatch]});
      patch={};
      patch[keyOrPatch]=value;
    }else if(keyOrPatch&&typeof keyOrPatch==="object"&&!Array.isArray(keyOrPatch)){
      patch=clone(keyOrPatch);
    }else{
      return Promise.resolve({ok:false,error:"setState expects a key and value or a patch object."});
    }
    return sendStateRequest({patch:patch});
  },
  deleteState:function(key){
    return sendStateRequest({deleteKeys:[String(key)]});
  },
  onStateChange:function(cb){
    if(typeof cb!=="function")return function(){};
    stateListeners.push(cb);
    return function(){
      var idx=stateListeners.indexOf(cb);
      if(idx>=0)stateListeners.splice(idx,1);
    };
  },
  toast:function(opts){
    if(!opts||typeof opts!=="object"||typeof opts.title!=="string")return;
    host.postMessage({
      t3Plugin:1,
      type:"toast",
      title:opts.title,
      description:typeof opts.description==="string"?opts.description:undefined,
      toastType:typeof opts.type==="string"?opts.type:undefined
    },"*");
  },
  setStatus:function(status){
    if(status===null){
      host.postMessage({t3Plugin:1,type:"status",status:null},"*");
      return;
    }
    if(!status||typeof status!=="object"||typeof status.text!=="string")return;
    host.postMessage({
      t3Plugin:1,
      type:"status",
      status:{
        text:status.text,
        until:typeof status.until==="number"&&Number.isFinite(status.until)?status.until:undefined,
        tone:typeof status.tone==="string"?status.tone:undefined
      }
    },"*");
  },
  getTheme:function(){
    return clone(theme);
  },
  onThemeChange:function(cb){
    if(typeof cb!=="function")return function(){};
    themeListeners.push(cb);
    return function(){
      var idx=themeListeners.indexOf(cb);
      if(idx>=0)themeListeners.splice(idx,1);
    };
  },
  saveAsset:function(fileOrBlob,opts){
    if(typeof Blob==="undefined"||!(fileOrBlob instanceof Blob)){
      return Promise.resolve({ok:false,error:"saveAsset expects a File or Blob."});
    }
    if(fileOrBlob.size<1){
      return Promise.resolve({ok:false,error:"Asset cannot be empty."});
    }
    if(fileOrBlob.size>${PLUGIN_ASSET_MAX_BYTES}){
      return Promise.resolve({ok:false,error:"Asset exceeds ${PLUGIN_ASSET_MAX_BYTES} bytes."});
    }
    var mimeType=(opts&&typeof opts.mimeType==="string"&&opts.mimeType.trim())||(typeof fileOrBlob.type==="string"&&fileOrBlob.type.trim())||"";
    if(!mimeType){
      return Promise.resolve({ok:false,error:"Asset MIME type is required."});
    }
    var name=(opts&&typeof opts.name==="string"&&opts.name.trim())||(typeof fileOrBlob.name==="string"&&fileOrBlob.name.trim())||undefined;
    return fileOrBlob.arrayBuffer().then(function(buffer){
      return new Promise(function(resolve){
        var id="req-"+(++nextReqId);
        pending[id]={resolve:resolve};
        host.postMessage({t3Plugin:1,type:"saveAsset",id:id,mimeType:mimeType,name:name,data:buffer},"*",[buffer]);
      });
    },function(err){
      return {ok:false,error:formatError(err)};
    });
  },
  getAssetUrl:function(assetId){
    if(typeof assetId!=="string"||!assetId.trim()){
      return Promise.resolve({ok:false,error:"assetId is required."});
    }
    return new Promise(function(resolve){
      var id="req-"+(++nextReqId);
      pending[id]={resolve:resolve};
      host.postMessage({t3Plugin:1,type:"getAssetUrl",id:id,assetId:assetId.trim()},"*");
    });
  },
  deleteAsset:function(assetId){
    if(typeof assetId!=="string"||!assetId.trim()){
      return Promise.resolve({ok:false,error:"assetId is required."});
    }
    return new Promise(function(resolve){
      var id="req-"+(++nextReqId);
      pending[id]={resolve:resolve};
      host.postMessage({t3Plugin:1,type:"deleteAsset",id:id,assetId:assetId.trim()},"*");
    });
  }
};
Object.defineProperty(api,"placement",{value:placement,enumerable:true,writable:false,configurable:false});
window.t3Plugin=Object.freeze(api);
host.postMessage({t3Plugin:1,type:"ready"},"*");
})();</script>`;
}

export function composePluginDocument(input: ComposePluginDocumentInput): string {
  const bodyHtml = stripLeadingBomAndDoctype(input.html);
  const validatedAssetPrefix =
    typeof input.assetOriginPrefix === "string" &&
    ASSET_ORIGIN_PREFIX_PATTERN.test(input.assetOriginPrefix)
      ? input.assetOriginPrefix
      : undefined;
  // Build CSP + document bootstrap on the 15-byte doctype prefix instead of scanning/copying 256 KiB HTML repeatedly.
  const bootstrapPrefix = injectMcpAppDocumentBootstrap(
    injectMcpAppCsp(
      "<!doctype html>",
      validatedAssetPrefix !== undefined
        ? { mediaResourceDomains: [validatedAssetPrefix] }
        : undefined,
    ),
    input.proofNonce,
  );
  const themeStyle = `<style id="t3-plugin-theme">${buildPluginThemeCss(input.theme)}</style>`;
  const sdkScript = buildPluginSdkScript({
    initialState: input.initialState,
    stateRevision: input.stateRevision,
    placement: input.placement,
    theme: input.theme,
  });
  return `${bootstrapPrefix}${themeStyle}${sdkScript}${bodyHtml}`;
}

const VALID_TOAST_TYPES = new Set(["info", "success", "warning", "error"]);
const VALID_STATUS_TONES = new Set(["neutral", "accent", "success", "warning", "danger"]);

export function parsePluginBridgeInbound(data: unknown): PluginBridgeInboundMessage | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  if (record.t3Plugin !== PLUGIN_BRIDGE_PROTOCOL_VERSION || typeof record.type !== "string") {
    return undefined;
  }

  switch (record.type) {
    case "ready":
      return { t3Plugin: 1, type: "ready" };
    case "setState": {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 64) {
        return undefined;
      }
      const patch =
        record.patch !== undefined &&
        typeof record.patch === "object" &&
        record.patch !== null &&
        !Array.isArray(record.patch)
          ? (record.patch as Readonly<Record<string, unknown>>)
          : undefined;
      const deleteKeys = Array.isArray(record.deleteKeys)
        ? record.deleteKeys.filter((k): k is string => typeof k === "string")
        : undefined;
      return {
        t3Plugin: 1,
        type: "setState",
        id: record.id,
        patch,
        deleteKeys,
      };
    }
    case "toast": {
      if (typeof record.title !== "string") return undefined;
      const title = record.title.trim().slice(0, 120);
      if (title.length === 0) return undefined;
      const description =
        typeof record.description === "string"
          ? record.description.trim().slice(0, 240) || undefined
          : undefined;
      const toastType =
        typeof record.toastType === "string" && VALID_TOAST_TYPES.has(record.toastType)
          ? (record.toastType as "info" | "success" | "warning" | "error")
          : undefined;
      return {
        t3Plugin: 1,
        type: "toast",
        title,
        description,
        toastType,
      };
    }
    case "status": {
      if (record.status === null) {
        return { t3Plugin: 1, type: "status", status: null };
      }
      if (typeof record.status !== "object" || record.status === null) return undefined;
      const status = record.status as Record<string, unknown>;
      if (typeof status.text !== "string") return undefined;
      const text = status.text.trim().slice(0, PLUGIN_STATUS_TEXT_MAX_CHARS);
      const until =
        typeof status.until === "number" && Number.isFinite(status.until)
          ? status.until
          : undefined;
      const tone =
        typeof status.tone === "string" && VALID_STATUS_TONES.has(status.tone)
          ? (status.tone as PluginStatusTone)
          : undefined;
      return {
        t3Plugin: 1,
        type: "status",
        status: { text, until, tone },
      };
    }
    case "error": {
      if (typeof record.message !== "string") return undefined;
      const message = record.message.trim().slice(0, 1024);
      if (message.length === 0) return undefined;
      return { t3Plugin: 1, type: "error", message };
    }
    case "keydown": {
      if (typeof record.key !== "string" || typeof record.code !== "string") return undefined;
      return {
        t3Plugin: 1,
        type: "keydown",
        key: record.key,
        code: record.code,
        metaKey: record.metaKey === true,
        ctrlKey: record.ctrlKey === true,
        shiftKey: record.shiftKey === true,
        altKey: record.altKey === true,
      };
    }
    case "heartbeatAck": {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 64) {
        return undefined;
      }
      return { t3Plugin: 1, type: "heartbeatAck", id: record.id };
    }
    case "wheel": {
      if (
        typeof record.deltaY !== "number" ||
        !Number.isFinite(record.deltaY) ||
        (record.deltaMode !== 0 && record.deltaMode !== 1 && record.deltaMode !== 2)
      ) {
        return undefined;
      }
      return {
        t3Plugin: 1,
        type: "wheel",
        deltaY: record.deltaY,
        deltaMode: record.deltaMode,
      };
    }
    case "saveAsset": {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 64) {
        return undefined;
      }
      if (typeof record.mimeType !== "string") return undefined;
      const mimeType = record.mimeType.trim();
      if (mimeType.length === 0 || mimeType.length > 128) return undefined;
      if (!(record.data instanceof ArrayBuffer)) return undefined;
      if (record.data.byteLength < 1 || record.data.byteLength > PLUGIN_ASSET_MAX_BYTES) {
        return undefined;
      }
      const name =
        typeof record.name === "string" ? record.name.trim().slice(0, 255) || undefined : undefined;
      return {
        t3Plugin: 1,
        type: "saveAsset",
        id: record.id,
        mimeType,
        name,
        data: record.data,
      };
    }
    case "getAssetUrl": {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 64) {
        return undefined;
      }
      if (typeof record.assetId !== "string") return undefined;
      const assetId = record.assetId.trim();
      if (assetId.length === 0 || assetId.length > 63) return undefined;
      return {
        t3Plugin: 1,
        type: "getAssetUrl",
        id: record.id,
        assetId,
      };
    }
    case "deleteAsset": {
      if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 64) {
        return undefined;
      }
      if (typeof record.assetId !== "string") return undefined;
      const assetId = record.assetId.trim();
      if (assetId.length === 0 || assetId.length > 63) return undefined;
      return {
        t3Plugin: 1,
        type: "deleteAsset",
        id: record.id,
        assetId,
      };
    }
    default:
      return undefined;
  }
}
