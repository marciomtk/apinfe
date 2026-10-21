import { env } from '../../../config/env.js';
import { ErroApi } from '../../../core/erros.js';

/**
 * Acesso ao painel de revenda do Beija-Flor ERP por HTTP (ASP.NET MVC com formulários comuns), sem navegador:
 * login com o token antifalsificação, lista de clientes (vem pronta no HTML) e gravação do formulário de edição
 * exatamente como o navegador enviaria, trocando só a validade.
 */
const BASE = env.BEIJAFLOR_URL.replace(/\/+$/, '') || 'https://revenda.beijaflorerp.com.br';
const TEMPO_LIMITE = 30_000;

export interface ClienteRevenda {
  id: string;
  situacao: string;
  /** dd/mm/aaaa ou '-' */
  validade: string;
  nome: string;
}

const decodificar = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const textoDe = (html: string) => decodificar(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function atributo(tag: string, nome: string) {
  const m = tag.match(new RegExp(`\\s${nome}="([^"]*)"`, 'i'));
  return m ? decodificar(m[1]) : null;
}

function tokenDe(html: string) {
  const tag = html.match(/<input[^>]*name="__RequestVerificationToken"[^>]*>/i)?.[0];
  const token = tag && atributo(tag, 'value');
  if (!token) throw new ErroApi(502, 'O painel do Beija-Flor mudou: não encontrei o token do formulário', 'beijaflor_layout');
  return token;
}

/** Campos do formulário como o navegador enviaria (sem os desabilitados; checkbox só se marcado) */
function camposDoFormulario(html: string): [string, string][] {
  const ini = html.search(/<form[^>]*method="post"/i);
  if (ini < 0) throw new ErroApi(502, 'O painel do Beija-Flor mudou: formulário de edição não encontrado', 'beijaflor_layout');
  let form = html.slice(ini, html.indexOf('</form>', ini));
  const campos: [string, string][] = [];
  const desabilitado = (a: string) => /\sdisabled/i.test(` ${a}`);
  form = form.replace(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi, (_, a: string, corpo: string) => {
    const nome = atributo(` ${a}`, 'name');
    if (nome && !desabilitado(a)) {
      const opcoes = [...corpo.matchAll(/<option([^>]*)>([^<]*)/gi)];
      const sel = opcoes.find((o) => /\sselected/i.test(` ${o[1]}`)) ?? opcoes[0];
      if (sel) campos.push([nome, atributo(` ${sel[1]}`, 'value') ?? decodificar(sel[2]).trim()]);
    }
    return '';
  });
  form = form.replace(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi, (_, a: string, corpo: string) => {
    const nome = atributo(` ${a}`, 'name');
    if (nome && !desabilitado(a)) campos.push([nome, decodificar(corpo)]);
    return '';
  });
  for (const [, a] of form.matchAll(/<input\b([^>]*)>/gi)) {
    const nome = atributo(` ${a}`, 'name');
    if (!nome || desabilitado(a)) continue;
    const tipo = (atributo(` ${a}`, 'type') ?? 'text').toLowerCase();
    if (['submit', 'button', 'reset', 'file', 'image'].includes(tipo)) continue;
    if ((tipo === 'checkbox' || tipo === 'radio') && !/\schecked/i.test(` ${a}`)) continue;
    campos.push([nome, atributo(` ${a}`, 'value') ?? (tipo === 'checkbox' ? 'on' : '')]);
  }
  return campos;
}

export class PainelBeijaflor {
  private cookies = new Map<string, string>();

  private async req(caminho: string, opcoes: { metodo?: 'GET' | 'POST'; corpo?: URLSearchParams } = {}) {
    let r: Response;
    try {
      r = await fetch(BASE + caminho, {
        method: opcoes.metodo ?? 'GET',
        body: opcoes.corpo,
        redirect: 'manual',
        signal: AbortSignal.timeout(TEMPO_LIMITE),
        headers: {
          cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          ...(opcoes.corpo && { 'content-type': 'application/x-www-form-urlencoded', referer: BASE + caminho }),
        },
      });
    } catch (e) {
      throw new ErroApi(502, `Sem resposta do painel do Beija-Flor (${e instanceof Error ? e.message : e})`, 'beijaflor_indisponivel');
    }
    for (const c of r.headers.getSetCookie()) {
      const [par] = c.split(';');
      const i = par.indexOf('=');
      if (i > 0) this.cookies.set(par.slice(0, i).trim(), par.slice(i + 1));
    }
    if (r.status >= 500) throw new ErroApi(502, `O painel do Beija-Flor respondeu com erro ${r.status}`, 'beijaflor_indisponivel');
    return r;
  }

  /** Página que exige login: sem sessão o painel redireciona para /Home/Login */
  private async pagina(caminho: string) {
    const r = await this.req(caminho);
    if (r.status >= 300 && r.status < 400) throw new ErroApi(502, 'A sessão no painel do Beija-Flor caiu', 'beijaflor_sessao');
    return r.text();
  }

  async entrar(usuario: string, senha: string) {
    const token = tokenDe(await (await this.req('/Home/Login')).text());
    const r = await this.req('/Home/Login', { metodo: 'POST', corpo: new URLSearchParams({ __RequestVerificationToken: token, Login: usuario, Senha: senha }) });
    // Sucesso = redireciona com o cookie de autenticação; senha errada devolve a própria página de login
    if (!(r.status >= 300 && r.status < 400) || !this.cookies.has('.ASPXAUTH'))
      throw new ErroApi(400, 'Usuário ou senha do painel Beija-Flor incorretos', 'beijaflor_login', { senha: 'Usuário ou senha incorretos' });
  }

  async listarClientes(): Promise<ClienteRevenda[]> {
    const html = await this.pagina('/MeusClientes');
    const corpo = html.slice(html.indexOf('<tbody'), html.indexOf('</tbody>'));
    const clientes: ClienteRevenda[] = [];
    for (const [linha] of corpo.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
      const id = linha.match(/\/MeusClientes\/Editar\/(\d+)/)?.[1];
      if (!id) continue;
      const colunas = [...linha.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => textoDe(c[1]));
      clientes.push({ id, situacao: colunas[0] ?? '', validade: colunas[1] ?? '', nome: colunas[3] ?? '' });
    }
    if (!clientes.length && !/id="revendas"/.test(html))
      throw new ErroApi(502, 'O painel do Beija-Flor mudou: tabela de clientes não encontrada', 'beijaflor_layout');
    return clientes;
  }

  /**
   * Grava a nova validade (dd/mm/aaaa) mantendo o resto do cadastro.
   * Só grava se o formulário ainda estiver com `esperada` (a validade vista na lista); devolve a validade encontrada e se gravou.
   */
  async alterarValidade(id: string, esperada: string, novaData: string) {
    const caminho = `/MeusClientes/Editar/${id}`;
    const campos = camposDoFormulario(await this.pagina(caminho));
    const atual = campos.find(([k]) => k === 'ValidadeLicenca');
    if (!atual) throw new ErroApi(502, 'O painel do Beija-Flor mudou: campo de validade não encontrado', 'beijaflor_layout');
    const encontrada = atual[1].split(' ')[0];
    if (encontrada !== esperada) return { encontrada, gravou: false };
    const r =await this.req(caminho, { metodo: 'POST', corpo: new URLSearchParams(campos.map(([k, v]) => [k, k === 'ValidadeLicenca' ? novaData : v])) });
    // Gravou = volta para a lista; 200 = o formulário voltou com erro de validação
    if (!(r.status >= 300 && r.status < 400)) {
      const html = await r.text();
      const erros = [...html.matchAll(/field-validation-error[^>]*>([^<]+)/gi)].map((m) => decodificar(m[1]).trim()).filter(Boolean);
      throw new Error(erros.length ? erros.join('; ') : `o painel não aceitou a gravação (HTTP ${r.status})`);
    }
    return { encontrada, gravou: true };
  }
}
