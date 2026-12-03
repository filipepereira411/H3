#!/usr/bin/env node
/**
 * agente-pc.js — agente local para o quiosque H3
 *
 * Corre na máquina do quiosque e permite que o pc.html encerre, reinicie ou
 * bloqueie o Windows. Sem dependências (Node >= 18).
 *
 *   node agente-pc.js                       -> http://127.0.0.1:8787/pc.html
 *   PORTA=9000 node agente-pc.js            -> muda a porta
 *   HOST=0.0.0.0 PC_TOKEN=segredo node agente-pc.js
 *                                           -> acessível na rede local (token obrigatório)
 *
 * Endpoints (JSON):
 *   GET  /api/estado                estado do agente e ação agendada
 *   POST /api/encerrar  { atraso }  shutdown /s /t <atraso>
 *   POST /api/reiniciar { atraso }  shutdown /r /t <atraso>
 *   POST /api/bloquear              bloqueia a sessão do Windows
 *   POST /api/cancelar              shutdown /a
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const RAIZ = __dirname;
const PAGINA = path.join(RAIZ, "pc.html");
const WINDOWS = process.platform === "win32";

const argPorta = (process.argv.find(a => a.startsWith("--porta=")) || "").split("=")[1];
const PORTA = Number(process.env.PORTA || argPorta || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const TOKEN = process.env.PC_TOKEN || "";
const LOOPBACK = HOST === "127.0.0.1" || HOST === "localhost" || HOST === "::1";
const ORIGENS = (process.env.PC_ORIGENS || [
  "https://h3-three-sepia.vercel.app",
  "https://kiosk-gamma-blush.vercel.app"
].join(",")).split(",").map(o => o.trim()).filter(Boolean);

const MAX_ATRASO = 3600;

/** Ação agendada: { tipo, fim } — fim em ms epoch. */
let agendada = null;

function log(...partes) {
  console.log("[agente-pc]", new Date().toLocaleTimeString("pt-PT"), ...partes);
}

function origemPermitida(origem) {
  if (!origem || origem === "null") return true; // curl ou ficheiro local
  if (ORIGENS.includes(origem)) return true;
  try {
    const { hostname } = new URL(origem);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

function cabecalhosCors(origem) {
  if (!origem || origem === "null") return {};
  return {
    "Access-Control-Allow-Origin": origem,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Pc-Token",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  };
}

function responder(res, estado, dados, origem) {
  const corpo = JSON.stringify(dados);
  res.writeHead(estado, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(corpo),
    "Cache-Control": "no-store",
    ...cabecalhosCors(origem)
  });
  res.end(corpo);
}

function lerCorpo(req) {
  return new Promise(resolve => {
    let bruto = "";
    req.on("data", parte => {
      bruto += parte;
      if (bruto.length > 4096) req.destroy();
    });
    req.on("end", () => {
      try { resolve(bruto ? JSON.parse(bruto) : {}); }
      catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

/** Normaliza o atraso pedido: 0..3600 segundos. */
function normalizarAtraso(valor, predefinido) {
  const n = Number(valor);
  if (!Number.isFinite(n)) return predefinido;
  return Math.min(MAX_ATRASO, Math.max(0, Math.round(n)));
}

function correr(comando, argumentos) {
  return new Promise((resolve, reject) => {
    execFile(comando, argumentos, { windowsHide: true }, erro => {
      if (erro) reject(erro);
      else resolve();
    });
  });
}

async function acao(tipo, atraso) {
  if (!WINDOWS) {
    const erro = new Error("Este agente só controla máquinas Windows.");
    erro.codigo = 501;
    throw erro;
  }
  if (tipo === "bloquear") {
    await correr("rundll32.exe", ["user32.dll,LockWorkStation"]);
    agendada = null;
    return;
  }
  const bandeira = tipo === "reiniciar" ? "/r" : "/s";
  await correr("shutdown.exe", [bandeira, "/t", String(atraso), "/c", "Quiosque H3"]);
  agendada = atraso > 0
    ? { tipo, fim: Date.now() + atraso * 1000 }
    : { tipo, fim: Date.now() };
}

async function cancelar() {
  if (!WINDOWS) {
    const erro = new Error("Este agente só controla máquinas Windows.");
    erro.codigo = 501;
    throw erro;
  }
  await correr("shutdown.exe", ["/a"]);
  agendada = null;
}

function estado() {
  const agora = Date.now();
  const restante = agendada && agendada.fim > agora
    ? Math.ceil((agendada.fim - agora) / 1000)
    : 0;
  if (agendada && restante <= 0) agendada = null;
  return {
    ok: true,
    agente: "agente-pc",
    hostname: os.hostname(),
    plataforma: process.platform,
    acao: agendada ? { tipo: agendada.tipo, restante } : null
  };
}

function servirPagina(res) {
  fs.readFile(PAGINA, (erro, dados) => {
    if (erro) {
      const corpo = "pc.html não encontrado junto do agente.";
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(corpo);
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": dados.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(dados);
  });
}

const servidor = http.createServer(async (req, res) => {
  const origem = req.headers.origin;
  const url = new URL(req.url, "http://localhost");

  if (req.method === "OPTIONS") {
    res.writeHead(origemPermitida(origem) ? 204 : 403, cabecalhosCors(origem));
    return res.end();
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/pc.html" || url.pathname === "/index.html")) {
    return servirPagina(res);
  }

  if (!url.pathname.startsWith("/api/")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Não encontrado");
  }

  if (!origemPermitida(origem)) {
    log("origem recusada:", origem);
    return responder(res, 403, { ok: false, erro: "Origem não autorizada." }, null);
  }

  // Token obrigatório sempre que o agente sai do loopback.
  if (TOKEN && req.headers["x-pc-token"] !== TOKEN) {
    return responder(res, 401, { ok: false, erro: "Token em falta ou inválido." }, origem);
  }

  const rota = url.pathname.slice(5).replace(/\/+$/, "");

  try {
    if (req.method === "GET" && rota === "estado") {
      return responder(res, 200, estado(), origem);
    }

    if (req.method !== "POST") {
      return responder(res, 405, { ok: false, erro: "Método não permitido." }, origem);
    }

    const corpo = await lerCorpo(req);

    if (rota === "encerrar" || rota === "reiniciar") {
      const atraso = normalizarAtraso(corpo.atraso, rota === "encerrar" ? 30 : 15);
      await acao(rota, atraso);
      log(rota, "agendado para", atraso, "s");
      return responder(res, 200, { ok: true, acao: estado().acao }, origem);
    }

    if (rota === "bloquear") {
      await acao("bloquear", 0);
      log("sessão bloqueada");
      return responder(res, 200, { ok: true, acao: null }, origem);
    }

    if (rota === "cancelar") {
      await cancelar();
      log("ação cancelada");
      return responder(res, 200, { ok: true, acao: null }, origem);
    }

    return responder(res, 404, { ok: false, erro: "Rota desconhecida." }, origem);
  } catch (e) {
    log("erro em", rota + ":", e.message);
    const codigo = e.codigo || 500;
    const detalhe = codigo === 501 ? e.message : "Não foi possível executar o comando.";
    return responder(res, codigo, { ok: false, erro: detalhe }, origem);
  }
});

if (!fs.existsSync(PAGINA)) {
  log("aviso: pc.html não está na mesma pasta do agente — a UI não vai abrir.");
}

if (!WINDOWS) {
  log("aviso: plataforma", process.platform, "— as ações de energia vão falhar (só Windows).");
}

if (!LOOPBACK && !TOKEN) {
  console.error(
    "[agente-pc] Recusado: com HOST=" + HOST + " é preciso definir PC_TOKEN.\n" +
    "            Ex.: PC_TOKEN=escolhe-um-segredo node agente-pc.js"
  );
  process.exit(1);
}

servidor.on("error", erro => {
  if (erro.code === "EADDRINUSE") {
    console.error("[agente-pc] A porta " + PORTA + " já está ocupada. Usa PORTA=outra.");
  } else {
    console.error("[agente-pc] " + erro.message);
  }
  process.exit(1);
});

servidor.listen(PORTA, HOST, () => {
  log("a ouvir em http://" + (HOST === "0.0.0.0" ? os.hostname() : HOST) + ":" + PORTA);
  log("abre http://localhost:" + PORTA + "/pc.html");
  if (!LOOPBACK) log("modo rede local — token ativo, origens permitidas:", ORIGENS.join(", "));
});

process.on("SIGINT", () => {
  log("a encerrar…");
  servidor.close(() => process.exit(0));
});
