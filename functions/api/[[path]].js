// API do site do casamento — Cloudflare Pages Functions + D1
// Variáveis no painel da Cloudflare:
//   DB    -> ligação (binding) com o banco D1
//   SENHA -> segredo (secret) com a senha da Área dos noivos

const COLS = { config: 1, itens: 1, gifts: 1, convites: 1, rsvp: 1, historico: 1, espera: 1, grupos: 1 };
const CFG_PUBLICO = ["casal", "data", "hora", "local", "endereco", "chave", "nome", "cidade", "acrescimo", "linkCartao", "rsvpPrazo", "entrega", "site"];
const MAX_BODY = 600000;
const TOKEN_HORAS = 24 * 7;

// ---------- utilidades ----------
function json(dados, status = 200, extra = {}) {
  return new Response(JSON.stringify(dados), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}
const erro = (msg, status = 400) => json({ erro: msg }, status);
const agora = () => new Date().toISOString();

function idAleatorio(n = 12) {
  const ch = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const a = new Uint32Array(n);
  crypto.getRandomValues(a);
  let s = "";
  for (let i = 0; i < n; i++) s += ch[a[i] % ch.length];
  return s;
}
function norm(t) {
  return String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/\(.*?\)/g, " ").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}
const texto = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

async function lerCorpo(request) {
  const tam = Number(request.headers.get("content-length") || 0);
  if (tam > MAX_BODY) throw new Error("grande");
  const t = await request.text();
  if (t.length > MAX_BODY) throw new Error("grande");
  return t ? JSON.parse(t) : {};
}

// ---------- banco ----------
async function listar(db, col) {
  const r = await db.prepare("SELECT id, data FROM docs WHERE col = ?").bind(col).all();
  return (r.results || []).map((x) => Object.assign({ id: x.id }, JSON.parse(x.data)));
}
async function pegar(db, col, id) {
  const r = await db.prepare("SELECT data FROM docs WHERE col = ? AND id = ?").bind(col, id).first();
  return r ? Object.assign({ id }, JSON.parse(r.data)) : null;
}
async function gravar(db, col, id, dados) {
  const d = Object.assign({}, dados);
  delete d.id;
  await db.prepare(
    "INSERT INTO docs (col, id, data, atualizado) VALUES (?, ?, ?, ?) ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, atualizado = excluded.atualizado"
  ).bind(col, id, JSON.stringify(d), agora()).run();
  return Object.assign({ id }, d);
}
async function apagar(db, col, id) {
  await db.prepare("DELETE FROM docs WHERE col = ? AND id = ?").bind(col, id).run();
}
async function config(db) {
  return (await pegar(db, "config", "site")) || {};
}

// ---------- autenticação ----------
async function hmac(segredo, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(segredo), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const s = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function iguais(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// A senha pode vir do segredo SENHA (painel) ou do banco (coleção privada "segredo").
async function senhaAtual(env, db) {
  if (env.SENHA && String(env.SENHA).trim()) return String(env.SENHA).trim();
  const s = await pegar(db, "segredo", "senha");
  return s && s.senha ? String(s.senha).trim() : "";
}
async function criarToken(senha) {
  const exp = String(Date.now() + TOKEN_HORAS * 3600 * 1000);
  return exp + "." + (await hmac(senha + "|noivos", exp));
}
async function tokenValido(senha, request) {
  const h = request.headers.get("authorization") || "";
  const t = h.replace(/^Bearer\s+/i, "");
  const [exp, sig] = t.split(".");
  if (!exp || !sig || !senha) return false;
  if (Number(exp) < Date.now()) return false;
  return iguais(sig, await hmac(senha + "|noivos", exp));
}

// ---------- regras de presentes ----------
function usoDosItens(gifts) {
  const uso = {};
  for (const g of gifts) {
    if (!g.itemId) continue;
    const u = (uso[g.itemId] = uso[g.itemId] || { conf: 0, pend: 0 });
    if (g.status === "confirmado") u.conf += g.qtd || 1;
    else if (g.status === "pendente" || g.status === "reservado") u.pend += g.qtd || 1;
  }
  return uso;
}
function prazoEncerrado(cfg, ev) {
  const prazo = ev === "cha" ? ((cfg.eventos || {}).cha || {}).rsvpPrazo : cfg.rsvpPrazo;
  if (!prazo) return false;
  // fim do dia do prazo no horário de Brasília (UTC-3)
  return Date.now() > new Date(prazo + "T23:59:59-03:00").getTime();
}
const eventoDe = (cv) => ((cv.eventos || [])[0] === "cha" ? "cha" : "casamento");
const CAMPOS_CHA = ["data", "hora", "local", "endereco", "rsvpPrazo", "mensagem", "entrega", "imagem"];
function chaPublico(cfg) {
  const e = (cfg.eventos || {}).cha || {};
  const o = {};
  for (const k of CAMPOS_CHA) if (e[k] !== undefined) o[k] = e[k];
  return o;
}
async function conviteDoCodigo(db, codigo) {
  codigo = texto(codigo, 40);
  if (!codigo) return null;
  const todos = await listar(db, "convites");
  return todos.find((c) => c.codigo === codigo) || todos.find((c) => !c.codigo && c.id === codigo) || null;
}

// ---------- fotos ----------
async function guardarFoto(db, dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || "");
  if (!m) return null;
  if (m[2].length > 400000) return null;
  const id = idAleatorio(16);
  await db.prepare("INSERT INTO fotos (id, mime, data) VALUES (?, ?, ?)").bind(id, m[1], m[2]).run();
  return "/api/foto/" + id;
}
function base64ParaBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}


// ---------- preparo automático do banco ----------
// Cria as tabelas se ainda não existirem e, se o banco estiver vazio, carrega os dados iniciais.
const DADOS_INICIAIS = [["config", "site", {"casal": "Lívia e Henrique", "data": "2027-05-15", "hora": "17:30", "local": "Igreja Matriz de Sant'Ana", "endereco": "Praça 9 de Julho, 5, Areias - SP", "capacidade": 180, "acrescimo": 0, "chave": "", "nome": "", "cidade": "", "linkCartao": ""}], ["convites", "familia-fabao-nu9a", {"codigo": "h94k4wkxvz", "enviado": false, "enviadoEm": "", "nome": "Família Fabão", "pessoas": ["Fábio", "Karen", "Ana Clara", "Maria", "Beatriz", "Gustavo"], "telefone": "", "eventos": ["casamento"]}], ["convites", "familia-matheus-63bt", {"codigo": "UNAUM4fqVX", "enviado": false, "enviadoEm": "", "eventos": ["casamento"], "lado": "noivo", "nome": "Família Matheus", "pessoas": ["Matheus", "Juliana"], "telefone": ""}], ["convites", "familia-tia-lourdes-9kgm", {"codigo": "ftAKWEknFX", "enviado": false, "enviadoEm": "", "nome": "Família Tia Lourdes", "pessoas": ["Lourdes", "Soraya", "Frank"], "telefone": "", "eventos": ["casamento"]}], ["convites", "familia-vanda-jzs2", {"codigo": "vaGYxwRPkx", "enviado": false, "enviadoEm": "", "nome": "Família Vanda", "pessoas": ["Vanda", "Adriano"], "telefone": "", "eventos": ["casamento"]}], ["espera", "espera-xandinho-jk92", {"lado": "noivo", "nome": "Xandinho", "ordem": 1, "pessoas": ["Xandinho", "Esposa"], "telefone": ""}], ["espera", "espera-luiz-antonio-3i8s", {"lado": "", "nome": "Luiz Antônio", "ordem": 2, "pessoas": ["Luiz Antônio", "Elizabeth"], "telefone": ""}], ["itens", "geladeira", {"categoria": "Casa", "descricao": "Frost free, inox, 2 portas, ~450 L, 220V.", "emoji": "🧊", "fisico": false, "linkCartao": "", "nome": "Geladeira", "ordem": 0, "qtd": 1, "valor": 4200}], ["itens", "panela", {"categoria": "Casa", "descricao": "Para o Henrique aprender a cozinhar.", "emoji": "🍳", "linkCartao": "", "nome": "Jogo de panelas", "ordem": 1, "qtd": 1, "valor": 1}], ["itens", "airfryer", {"categoria": "Casa", "descricao": "A salvadora dos jantares de semana.", "emoji": "🍟", "fisico": true, "linkCartao": "", "nome": "Air fryer", "ordem": 2, "qtd": 1, "valor": 450}], ["itens", "jogocama", {"categoria": "Casa", "descricao": "Lençol que a gente não precisa brigar pra dividir.", "emoji": "🛏️", "linkCartao": "", "nome": "Jogo de cama", "ordem": 3, "qtd": 2, "valor": 220}], ["itens", "passagens", {"categoria": "Lua de mel", "descricao": "Cada cota nos leva um pouquinho mais longe.", "emoji": "✈️", "linkCartao": "", "nome": "Passagens da lua de mel", "ordem": 4, "qtd": 20, "valor": 250}], ["itens", "jantar", {"categoria": "Lua de mel", "descricao": "Com vista pro mar, de preferência.", "emoji": "🍷", "linkCartao": "", "nome": "Jantar romântico na lua de mel", "ordem": 5, "qtd": 3, "valor": 300}], ["itens", "pizza", {"categoria": "Divertidos", "descricao": "Tradição de domingo garantida.", "emoji": "🍕", "linkCartao": "", "nome": "Primeira pizza de casados", "ordem": 6, "qtd": 5, "valor": 90}], ["itens", "sogra", {"categoria": "Divertidos", "descricao": "Brincadeira! (Mas aceitamos.)", "emoji": "🛡️", "linkCartao": "", "nome": "Seguro contra visita surpresa da sogra", "ordem": 7, "qtd": 3, "valor": 150}], ["itens", "buffet", {"categoria": "Festa", "descricao": "Pra ninguém sair com fome da festa.", "emoji": "🎂", "linkCartao": "", "nome": "Ajuda no buffet", "ordem": 8, "qtd": 6, "valor": 500}], ["itens", "livre", {"categoria": "Lua de mel", "descricao": "Você escolhe quanto quer dar — tudo ajuda!", "emoji": "💝", "linkCartao": "", "livre": true, "nome": "Contribua com qualquer valor", "ordem": 9, "qtd": 1, "valor": 100}]];
let bancoPronto = false;
async function prepararBanco(db) {
  if (bancoPronto) return;
  await db.prepare("CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, atualizado TEXT NOT NULL, PRIMARY KEY (col, id))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS fotos (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data TEXT NOT NULL)").run();
  const tem = await db.prepare("SELECT COUNT(*) AS n FROM docs WHERE col <> 'segredo'").first();
  if (!tem || !tem.n) {
    for (const [col, id, data] of DADOS_INICIAIS) {
      await db.prepare("INSERT OR IGNORE INTO docs (col, id, data, atualizado) VALUES (?, ?, ?, ?)").bind(col, id, JSON.stringify(data), new Date().toISOString()).run();
    }
  }
  bancoPronto = true;
}

// ---------- rotas ----------
// ---------- salvar a data no calendário (arquivo .ics do casamento, usado no iPhone) ----------
const HORAS_FESTA = 6; // 17h30 às 23h30
function icsTexto(t) {
  return String(t || "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/([,;])/g, "\\$1");
}
function icsLinha(l) {
  // o padrão limita cada linha a 75 bytes; a continuação começa com espaço
  const enc = new TextEncoder();
  const saida = [];
  let atual = "", n = 0;
  for (const ch of l) {
    const b = enc.encode(ch).length;
    if (n + b > 73) { saida.push(atual); atual = " "; n = 1; }
    atual += ch; n += b;
  }
  saida.push(atual);
  return saida.join("\r\n");
}
function agendaIcs(cfg, link) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cfg.data || "")) return null;
  const hora = /^\d{2}:\d{2}$/.test(cfg.hora || "") ? cfg.hora : "";
  const utc = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const ini = new Date(cfg.data + "T" + (hora || "12:00") + ":00-03:00");
  if (isNaN(ini.getTime())) return null;
  const quando = hora
    ? ["DTSTART:" + utc(ini), "DTEND:" + utc(new Date(ini.getTime() + HORAS_FESTA * 3600000))]
    : ["DTSTART;VALUE=DATE:" + cfg.data.replace(/-/g, "")];
  const nome = "Casamento " + (cfg.casal || "");
  const aviso = (dias) => ["BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + icsTexto(nome), "TRIGGER:-P" + dias + "D", "END:VALARM"];
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Livia e Henrique//Convite//PT-BR", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT", "UID:casamento@livia-henrique", "DTSTAMP:" + utc(new Date()), ...quando,
    "SUMMARY:" + icsTexto(nome.trim()),
    "LOCATION:" + icsTexto([cfg.local, cfg.endereco].filter(Boolean).join(", ")),
    ...(link ? ["DESCRIPTION:" + icsTexto("Nosso convite: " + link)] : []),
    ...aviso(7), ...aviso(1),
    "END:VEVENT", "END:VCALENDAR", "",
  ].map(icsLinha).join("\r\n");
}

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return erro("Banco não configurado (ligação DB).", 500);
  try { await prepararBanco(db); } catch (e) { return erro("Não consegui preparar o banco.", 500); }
  const url = new URL(request.url);
  const partes = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const metodo = request.method;

  try {
    // ===== público =====
    if (metodo === "GET" && partes[0] === "publico") {
      const [cfg, itens0, gifts] = await Promise.all([config(db), listar(db, "itens"), listar(db, "gifts")]);
      const pub = {};
      for (const k of CFG_PUBLICO) if (cfg[k] !== undefined) pub[k] = cfg[k];
      // os presentes e dados do chá só aparecem para quem tem o link de um convite do chá
      const cv = await conviteDoCodigo(db, url.searchParams.get("c"));
      const temCha = !!cv && eventoDe(cv) === "cha";
      if (temCha) pub.eventos = { cha: chaPublico(cfg) };
      const itens = itens0.filter((i) => (i.evento === "cha" ? temCha : true));
      const ids = new Set(itens.map((i) => i.id));
      return json({ cfg: pub, itens, uso: usoDosItens(gifts.filter((g) => ids.has(g.itemId))) });
    }

    if (metodo === "GET" && partes[0] === "agenda.ics") {
      const cfg = await config(db);
      const codigo = url.searchParams.get("c");
      const cv = codigo ? await conviteDoCodigo(db, codigo) : null;
      const link = cv && eventoDe(cv) === "casamento" ? url.origin + "/#c-" + (cv.codigo || cv.id) : "";
      const ics = agendaIcs(cfg, link);
      if (!ics) return erro("A data do casamento ainda não foi definida.", 404);
      return new Response(ics, { headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": 'inline; filename="casamento.ics"', "cache-control": "no-store" } });
    }

    if (metodo === "GET" && partes[0] === "convite" && partes[1]) {
      const cv = await conviteDoCodigo(db, partes[1]);
      if (!cv) return erro("Convite não encontrado.", 404);
      const ev = eventoDe(cv);
      const resp = await pegar(db, "rsvp", cv.id + "__" + ev);
      return json({
        convite: { id: cv.id, codigo: cv.codigo || cv.id, nome: cv.nome, pessoas: cv.pessoas || [], evento: ev, eventos: [ev], aberto: !!cv.aberto && ev === "casamento" },
        resposta: resp ? { id: resp.id, respostas: resp.respostas || [], respondidoEm: resp.respondidoEm } : null,
      });
    }

    if (metodo === "POST" && partes[0] === "confirmar") {
      const b = await lerCorpo(request);
      const cfg = await config(db);
      const cv = await conviteDoCodigo(db, b.codigo);
      if (!cv) return erro("Convite não encontrado.", 404);
      const ev = eventoDe(cv);
      if (prazoEncerrado(cfg, ev)) return erro("O prazo de confirmação terminou.", 403);
      const pessoas = cv.pessoas || [];
      const recebidas = Array.isArray(b.respostas) ? b.respostas : [];
      const respostas = pessoas.map((n) => {
        const r = recebidas.find((x) => norm(x && x.nome) === norm(n));
        return r ? { nome: n, vai: !!r.vai } : null;
      });
      if (respostas.some((r) => !r)) return erro("Marque Vai ou Não vai para cada pessoa.");
      if (cv.aberto && ev === "casamento") {
        // convite em que o convidado informa os acompanhantes (sem limite; trava de segurança em 40 nomes)
        const vistos = new Set(pessoas.map(norm));
        for (const x of recebidas) {
          const n = texto(x && x.nome, 80), k = norm(n);
          if (!n || !k || vistos.has(k)) continue;
          vistos.add(k);
          respostas.push({ nome: n, vai: true, extra: true });
          if (respostas.length >= pessoas.length + 40) break;
        }
      }
      const id = cv.id + "__" + ev;
      const antes = await pegar(db, "rsvp", id);
      const quando = agora();
      const doc = await gravar(db, "rsvp", id, { conviteId: cv.id, convite: cv.nome, evento: ev, respostas, respondidoEm: quando });
      // histórico
      const ant = (antes && antes.respostas) || [];
      const mudancas = respostas.map((r) => {
        const a = ant.find((x) => norm(x.nome) === norm(r.nome));
        const de = a ? (a.vai ? "vai" : "não vai") : "—", para = r.vai ? "vai" : "não vai";
        return de === para ? null : { nome: r.nome, de, para };
      }).filter(Boolean);
      if (mudancas.length || !antes) {
        const h = (await pegar(db, "historico", cv.id)) || { itens: [] };
        const itens = (h.itens || []).concat([{ em: quando, por: "convidado", mudancas }]).slice(-60);
        await gravar(db, "historico", cv.id, { itens });
      }
      return json({ ok: true, resposta: { id: doc.id, respostas: doc.respostas, respondidoEm: doc.respondidoEm } });
    }

    if (metodo === "POST" && partes[0] === "presente") {
      const b = await lerCorpo(request);
      const item = await pegar(db, "itens", texto(b.itemId, 80));
      if (!item) return erro("Presente não encontrado.", 404);
      if (item.evento === "cha") {
        const cvc = await conviteDoCodigo(db, b.codigo);
        if (!cvc || eventoDe(cvc) !== "cha") return erro("Presente não encontrado.", 404);
      }
      const metodoPg = ["pix", "cartao", "fisico"].includes(b.metodo) ? b.metodo : null;
      if (!metodoPg) return erro("Forma de pagamento inválida.");
      if (metodoPg === "fisico" && !item.fisico) return erro("Este presente não aceita presente físico.");
      const nome = texto(b.nome, 80);
      if (!nome) return erro("Coloque seu nome, por favor.");
      const telefone = texto(b.telefone, 30);
      if (metodoPg === "fisico" && telefone.replace(/\D/g, "").length < 8) return erro("Coloque seu telefone para combinarmos a entrega.");
      const gifts = await listar(db, "gifts");
      const u = usoDosItens(gifts)[item.id] || { conf: 0, pend: 0 };
      const total = item.livre ? Infinity : Math.max(1, Number(item.qtd) || 1);
      const livres = total - u.conf - u.pend;
      const qtd = item.livre ? 1 : Math.max(1, Math.floor(Number(b.qtd) || 1));
      if (qtd > livres) return erro("Este presente acabou de ser escolhido por outra pessoa. Escolha outro, por favor.", 409);
      const cfg = await config(db);
      let base = item.livre ? Math.round((Number(b.valorLivre) || 0) * 100) / 100 : (Number(item.valor) || 0) * qtd;
      if (item.livre && (base < 1 || base > 100000)) return erro("Valor inválido.");
      const valor = metodoPg === "pix" ? base : metodoPg === "cartao" ? Math.round(base * (1 + (Number(cfg.acrescimo) || 0) / 100) * 100) / 100 : 0;
      const g = {
        itemId: item.id, itemNome: item.nome, qtd, valor, metodo: metodoPg, nome, telefone: metodoPg === "fisico" ? telefone : "",
        mensagem: texto(b.mensagem, 500), status: metodoPg === "fisico" ? "reservado" : "pendente", criadoEm: agora(), evento: item.evento === "cha" ? "cha" : "casamento",
      };
      await gravar(db, "gifts", idAleatorio(14), g);
      return json({ ok: true });
    }

    if (metodo === "GET" && partes[0] === "foto" && partes[1]) {
      const f = await db.prepare("SELECT mime, data FROM fotos WHERE id = ?").bind(partes[1]).first();
      if (!f) return new Response("não encontrada", { status: 404 });
      return new Response(base64ParaBytes(f.data), { headers: { "content-type": f.mime, "cache-control": "public, max-age=31536000, immutable" } });
    }

    // ===== noivos =====
    if (metodo === "POST" && partes[0] === "login") {
      const b = await lerCorpo(request);
      const senha = await senhaAtual(env, db);
      if (!senha) return erro("Senha ainda não cadastrada. Cadastre pelo Console do banco D1 (veja o README).", 500);
      await new Promise((r) => setTimeout(r, 600)); // freia tentativas em sequência
      const ok = iguais(await hmac("cmp", String(b.senha || "").trim()), await hmac("cmp", senha));
      if (!ok) return erro("Senha incorreta.", 401);
      return json({ token: await criarToken(senha) });
    }

    if (partes[0] === "admin") {
      const senhaVigente = await senhaAtual(env, db);
      if (!(await tokenValido(senhaVigente, request))) return erro("Entre novamente na Área dos noivos.", 401);

      if (metodo === "POST" && partes[1] === "senha") {
        if (env.SENHA) return erro("A senha está definida no painel da Cloudflare (SENHA). Altere por lá.", 400);
        const b = await lerCorpo(request);
        const nova = String(b.nova || "").trim();
        if (nova.length < 8) return erro("Use uma senha com pelo menos 8 caracteres.");
        await gravar(db, "segredo", "senha", { senha: nova });
        return json({ ok: true, token: await criarToken(nova) });
      }

      if (metodo === "GET" && partes[1] === "tudo") {
        const [cfg, itens, gifts, convites, rsvp, historico, espera, grupos] = await Promise.all(
          ["config", "itens", "gifts", "convites", "rsvp", "historico", "espera", "grupos"].map((c) => listar(db, c))
        );
        return json({ cfg: (cfg.find((x) => x.id === "site") || {}), itens, gifts, convites, rsvp, historico, espera, grupos });
      }

      const col = partes[1], id = partes[2];
      if (!COLS[col] || !id || id.length > 120) return erro("Endereço inválido.", 404);
      if (col === "config" && id !== "site") return erro("Endereço inválido.", 404);

      if (metodo === "PUT") {
        const b = await lerCorpo(request);
        if (typeof b !== "object" || Array.isArray(b) || !b) return erro("Dados inválidos.");
        if (col === "config") {
          delete b.senhaHash;
          const ch = b.eventos && b.eventos.cha;
          if (ch && typeof ch.imagem === "string" && ch.imagem.startsWith("data:")) {
            const u = await guardarFoto(db, ch.imagem);
            if (!u) return erro("Não consegui salvar a imagem do chá. Tente uma imagem menor.");
            ch.imagem = u;
          }
        }
        if (col === "itens" && typeof b.imagem === "string" && b.imagem.startsWith("data:")) {
          const u = await guardarFoto(db, b.imagem);
          if (!u) return erro("Não consegui salvar essa foto. Tente uma imagem menor.");
          b.imagem = u;
        }
        const salvo = await gravar(db, col, id, b);
        return json({ ok: true, doc: salvo });
      }
      if (metodo === "DELETE") {
        await apagar(db, col, id);
        return json({ ok: true });
      }
      return erro("Método não permitido.", 405);
    }

    return erro("Não encontrado.", 404);
  } catch (e) {
    if (e && e.message === "grande") return erro("Envio grande demais.", 413);
    if (e instanceof SyntaxError) return erro("Dados inválidos.");
    return erro("Erro no servidor. Tente de novo.", 500);
  }
}


// ---------- página do convite do chá (prévia do WhatsApp com a arte do chá) ----------
export async function paginaCha(request, env) {
  const url = new URL(request.url);
  const base = await env.ASSETS.fetch(new Request(new URL("/", url).toString(), { headers: request.headers }));
  try {
    const db = env.DB;
    if (!db) return base;
    await prepararBanco(db);
    const codigo = decodeURIComponent(url.pathname.split("/")[2] || "");
    const cv = await conviteDoCodigo(db, codigo);
    if (!cv || eventoDe(cv) !== "cha") return base;
    const cfg = await config(db);
    const ch = (cfg.eventos || {}).cha || {};
    const casal = cfg.casal || "";
    const img = ch.imagem ? (ch.imagem.startsWith("http") ? ch.imagem : url.origin + ch.imagem) : "";
    const titulo = "Chá de panela e bar" + (casal ? " · " + casal : "");
    const desc = (casal ? casal + " convidam" : "Convite") + " para o chá de panela e bar. Toque para abrir o seu convite.";
    const meta = (prop, valor) => ({ element(e) { e.setAttribute("content", valor); } });
    let rw = new HTMLRewriter()
      .on('meta[property="og:title"]', meta("t", titulo))
      .on('meta[property="og:description"]', meta("d", desc));
    if (img) {
      rw = rw.on('meta[property="og:image"]', meta("i", img))
        .on('meta[property="og:image:width"]', { element(e) { e.remove(); } })
        .on('meta[property="og:image:height"]', { element(e) { e.remove(); } })
        .on('meta[property="og:image:type"]', { element(e) { e.remove(); } });
    }
    const r = rw.transform(base);
    const h = new Headers(r.headers);
    h.set("cache-control", "no-store");
    return new Response(r.body, { status: 200, headers: h });
  } catch (e) {
    return base;
  }
}
