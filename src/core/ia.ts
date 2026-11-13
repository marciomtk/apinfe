import { env } from '../config/env.js';
import { ErroApi } from './erros.js';

/*
 * Leitura de documentos com IA (Google Gemini): boleto, nota fiscal, recibo, fatura…
 * O arquivo vai junto na requisição (inline) e a resposta vem em JSON no formato fixo abaixo (responseSchema).
 * A chave da API vem do /adm (cifrada no banco) e só é aberta em memória aqui na API.
 */

export interface ConfigIa {
  provedor: 'gemini';
  modelo: string;
  chave: string;
}

/** O que a IA devolve de um documento (datas AAAA-MM-DD; valores em reais) */
export interface ExtracaoDocumento {
  tipoDocumento: 'boleto' | 'nota_fiscal' | 'recibo' | 'fatura' | 'outro';
  descricao: string;
  fornecedorNome: string;
  fornecedorDocumento: string;
  competencia: string;
  valor: number;
  vencimento: string;
  formaPagamento: 'boleto' | 'pix' | 'cartao' | 'transferencia' | 'dinheiro' | 'outro' | '';
  linhaDigitavel: string;
  codigoReferencia: string;
  observacao: string;
}

const base = () => (env.GEMINI_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');

const PROMPT = `Você lê documentos financeiros brasileiros (boleto, nota fiscal, recibo, fatura) para lançar uma DESPESA no contas a pagar.
Extraia os dados do documento e responda só com o JSON pedido:
- tipoDocumento: boleto, nota_fiscal, recibo, fatura ou outro.
- descricao: resumo curto do que está sendo pago (ex.: "Boleto de cobrança de mensalidade EasyGourmet"), até 80 caracteres.
- fornecedorNome: quem recebe o pagamento (beneficiário/cedente/emitente), como aparece no documento.
- fornecedorDocumento: CNPJ ou CPF de quem recebe, só os dígitos ("" se não houver).
- competencia: data de emissão/do documento (AAAA-MM-DD); se não houver, a data de processamento; senão "".
- valor: valor a pagar (número, ex.: 12.5).
- vencimento: data de vencimento (AAAA-MM-DD) ou "".
- formaPagamento: boleto (quando há linha digitável/código de barras), pix, cartao, transferencia, dinheiro ou outro (quando não der para saber).
- linhaDigitavel: a linha digitável do boleto só com dígitos ("" se não for boleto).
- codigoReferencia: número do documento / nosso número / número da nota ("" se não houver).
- observacao: informação útil para o financeiro que não coube nos outros campos ("" se nada).
Não invente dados: o que não estiver no documento fica vazio.`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    tipoDocumento: { type: 'STRING', enum: ['boleto', 'nota_fiscal', 'recibo', 'fatura', 'outro'] },
    descricao: { type: 'STRING' },
    fornecedorNome: { type: 'STRING' },
    fornecedorDocumento: { type: 'STRING' },
    competencia: { type: 'STRING' },
    valor: { type: 'NUMBER' },
    vencimento: { type: 'STRING' },
    // O Gemini não aceita opção vazia em enum: sem forma identificada, "outro"
    formaPagamento: { type: 'STRING', enum: ['boleto', 'pix', 'cartao', 'transferencia', 'dinheiro', 'outro'] },
    linhaDigitavel: { type: 'STRING' },
    codigoReferencia: { type: 'STRING' },
    observacao: { type: 'STRING' },
  },
  required: ['tipoDocumento', 'descricao', 'fornecedorNome', 'fornecedorDocumento', 'competencia', 'valor', 'vencimento', 'formaPagamento', 'linhaDigitavel', 'codigoReferencia', 'observacao'],
};

/** Erro do provedor como 502, com a mensagem dele (sem a chave) */
async function erroProvedor(res: Response, acao: string) {
  const corpo = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  const msg = corpo?.error?.message?.slice(0, 300);
  const dica = res.status === 400 && /API key/i.test(msg ?? '') ? ' — confira a chave no /adm' : res.status === 404 ? ' — modelo não encontrado' : res.status === 429 ? ' — limite de uso da chave atingido' : '';
  return new ErroApi(502, `${acao}: HTTP ${res.status}${msg ? ` (${msg})` : ''}${dica}`, 'ia_erro');
}

async function chamar(url: string, chave: string, init: RequestInit, acao: string) {
  try {
    return await fetch(url, { ...init, headers: { 'content-type': 'application/json', 'x-goog-api-key': chave, ...init.headers }, signal: AbortSignal.timeout(90_000) });
  } catch (e) {
    throw new ErroApi(502, `${acao}: ${e instanceof Error ? e.message : String(e)}`, 'ia_erro');
  }
}

/** Modelos que a chave pode usar para ler documentos (só os Gemini de texto; sem imagem, voz, agentes…) */
export async function listarModelos(chave: string) {
  const res = await chamar(`${base()}/v1beta/models?pageSize=200`, chave, { method: 'GET' }, 'Falha ao listar os modelos do Gemini');
  if (!res.ok) throw await erroProvedor(res, 'Falha ao listar os modelos do Gemini');
  const j = (await res.json()) as { models?: { name?: string; supportedGenerationMethods?: string[] }[] };
  const fora = /image|tts|transcribe|robotics|computer-use|nano|omni|customtools|banana|embedding|aqa|learnlm/i;
  return (j.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => (m.name ?? '').replace(/^models\//, ''))
    .filter((n) => n.startsWith('gemini-') && !fora.test(n))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/**
 * Confere a chave e o modelo com uma geração mínima (alguns modelos aparecem na lista mas não estão liberados
 * para a chave; só a geração mostra isso).
 */
export async function testarIa(c: ConfigIa) {
  const res = await chamar(
    `${base()}/v1beta/models/${encodeURIComponent(c.modelo)}:generateContent`,
    c.chave,
    { method: 'POST', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Responda apenas: ok' }] }], generationConfig: { maxOutputTokens: 5, temperature: 0 } }) },
    'Falha ao acessar o Gemini',
  );
  if (!res.ok) throw await erroProvedor(res, 'Falha ao acessar o Gemini');
  await res.arrayBuffer();
  return { modelo: c.modelo };
}

const data = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
const texto = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Lê o documento e devolve os campos para a despesa */
export async function extrairDocumento(c: ConfigIa, arquivo: { tipoMime: string; conteudo: Buffer }): Promise<ExtracaoDocumento> {
  const res = await chamar(
    `${base()}/v1beta/models/${encodeURIComponent(c.modelo)}:generateContent`,
    c.chave,
    {
      method: 'POST',
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: arquivo.tipoMime, data: arquivo.conteudo.toString('base64') } }, { text: PROMPT }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
      }),
    },
    'Falha ao ler o documento com IA',
  );
  if (!res.ok) throw await erroProvedor(res, 'Falha ao ler o documento com IA');
  const corpo = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const bruto = corpo.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(bruto);
  } catch {
    throw new ErroApi(502, 'A IA não devolveu os dados no formato esperado. Tente de novo.', 'ia_resposta_invalida');
  }
  const tipos = ['boleto', 'nota_fiscal', 'recibo', 'fatura', 'outro'] as const;
  const formas = ['boleto', 'pix', 'cartao', 'transferencia', 'dinheiro', 'outro'] as const;
  return {
    tipoDocumento: tipos.includes(j.tipoDocumento as never) ? (j.tipoDocumento as ExtracaoDocumento['tipoDocumento']) : 'outro',
    descricao: texto(j.descricao, 200),
    fornecedorNome: texto(j.fornecedorNome, 150),
    fornecedorDocumento: texto(j.fornecedorDocumento, 30).replace(/\D/g, ''),
    competencia: data(j.competencia),
    valor: typeof j.valor === 'number' && Number.isFinite(j.valor) && j.valor > 0 ? Math.round(j.valor * 100) / 100 : 0,
    vencimento: data(j.vencimento),
    formaPagamento: formas.includes(j.formaPagamento as never) ? (j.formaPagamento as ExtracaoDocumento['formaPagamento']) : '',
    linhaDigitavel: texto(j.linhaDigitavel, 60).replace(/\D/g, ''),
    codigoReferencia: texto(j.codigoReferencia, 60),
    observacao: texto(j.observacao, 500),
  };
}

/* =========================== Agente Rino-I.A: descrição de produto =========================== */

export interface DadosDescricaoProduto {
  nome: string;
  categoria?: string;
  unidade?: string;
  /** Insumos da ficha técnica (ex.: açaí, uva, granola, leite em pó) */
  ingredientes?: string[];
  /** true: parágrafo + lista em HTML; false: só um ou dois parágrafos de texto corrido */
  formatado: boolean;
  /** Empresa do ramo de alimentação (restaurante, lanchonete, delivery): tom de cardápio */
  gourmet: boolean;
}

/**
 * O card do e-commerce já mostra a foto e o nome: a descrição complementa, sem repetir o nome. Com ingredientes
 * da ficha técnica, a IA fala deles; sem dados, fala de forma geral (nada de peso, marca, garantia ou preço).
 */
function promptDescricao(d: DadosDescricaoProduto) {
  const tom = d.gourmet
    ? 'A empresa é do ramo de alimentação (restaurante, lanchonete, delivery): escreva como num cardápio, de forma apetitosa, falando de sabor, textura, aroma e de como o prato ou a bebida é servido.'
    : 'Escreva de forma comercial e objetiva, destacando benefícios e usos do produto.';
  const formato = d.formatado
    ? 'Formato: HTML simples com um parágrafo curto (<p>) e uma lista (<ul><li>) com 3 a 5 itens; use <strong> só para destacar uma ou duas palavras. Use apenas as tags p, strong, em, ul e li.'
    : 'Formato: texto corrido, sem listas e sem formatação, em um ou dois parágrafos curtos, cada um dentro de <p>. Use apenas a tag p.';
  return `Você é o Agente Rino-I.A e escreve descrições de produto para lojas virtuais e cardápios digitais brasileiros.
A descrição aparece no card do produto, logo abaixo da foto e do nome. Por isso:
- NÃO escreva o nome do produto, nem comece apresentando o produto pelo nome (o card já mostra o nome);
- vá direto ao que importa: características, ingredientes, sabor, uso ou ocasião;
- seja breve: no máximo 60 palavras.
${tom}
Se houver ingredientes, cite os principais de forma natural. Não invente dados que não estejam nas informações
(peso, volume, marca, garantia, preço, validade, calorias); quando não souber, fale de forma geral.
${formato}
Sem estilos, classes, links, imagens ou títulos. Responda só com o HTML, sem comentários e sem bloco de código.`;
}

/** Gera a descrição a partir do nome, da categoria e dos ingredientes da ficha técnica */
export async function sugerirDescricaoProduto(c: ConfigIa, d: DadosDescricaoProduto): Promise<string> {
  const info = [
    `Produto: ${d.nome}`,
    d.categoria && `Categoria: ${d.categoria}`,
    d.unidade && `Unidade de venda: ${d.unidade}`,
    d.ingredientes?.length && `Ingredientes (ficha técnica): ${d.ingredientes.join(', ')}`,
  ]
    .filter(Boolean)
    .join('\n');
  const res = await chamar(
    `${base()}/v1beta/models/${encodeURIComponent(c.modelo)}:generateContent`,
    c.chave,
    {
      method: 'POST',
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: `${promptDescricao(d)}\n\n${info}` }] }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 800 },
      }),
    },
    'Falha ao gerar a descrição com IA',
  );
  if (!res.ok) throw await erroProvedor(res, 'Falha ao gerar a descrição com IA');
  const corpo = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const bruto = (corpo.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').replace(/^```(?:html)?\s*|\s*```$/g, '').trim();
  // Sem formatação: mesmo que a IA mande lista ou negrito, fica só texto em parágrafos
  const html = d.formatado ? limparHtml(bruto) : limparHtml(bruto.replace(/<li\b[^>]*>/gi, '<p>').replace(/<\/li>/gi, '</p>').replace(/<\/?(ul|ol|strong|b|em|i|u|s)\b[^>]*>/gi, ''));
  if (!html) throw new ErroApi(502, 'A IA não devolveu uma descrição. Tente de novo.', 'ia_resposta_invalida');
  return html;
}

/**
 * HTML da descrição: só as tags de formatação do editor (p, br, strong/b, em/i, u, s, ul, ol, li, h2, h3, a com
 * http/https) e text-align no style; o resto (scripts, eventos, estilos, iframes…) sai.
 */
export function limparHtml(html: string): string {
  const permitidas = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'h2', 'h3', 'a']);
  const semPerigosas = html.replace(/<(script|style|iframe|object|embed|template|svg|math)[\s\S]*?<\/\1\s*>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  return semPerigosas
    .replace(/<\/?([a-z0-9]+)([^>]*)>/gi, (tag, nome: string, attrs: string) => {
      const n = nome.toLowerCase();
      if (!permitidas.has(n)) return '';
      if (tag.startsWith('</')) return `</${n}>`;
      if (n === 'a') {
        const href = /href\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? /href\s*=\s*'([^']*)'/i.exec(attrs)?.[1] ?? '';
        return /^https?:\/\//i.test(href) ? `<a href="${href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">` : '<a>';
      }
      const alinhamento = /text-align\s*:\s*(left|center|right|justify)/i.exec(attrs)?.[1]?.toLowerCase();
      return alinhamento && ['p', 'h2', 'h3', 'li'].includes(n) ? `<${n} style="text-align: ${alinhamento}">` : `<${n}>`;
    })
    .trim()
    .slice(0, 20_000);
}

/* =========================== Leitura de captcha (Tarefas do /adm) =========================== */

/** Lê os caracteres de uma imagem de captcha; devolve só letras e números, sem espaços */
export async function lerCaptcha(c: ConfigIa, imagem: { tipoMime: string; conteudo: Buffer }): Promise<string> {
  const res = await chamar(
    `${base()}/v1beta/models/${encodeURIComponent(c.modelo)}:generateContent`,
    c.chave,
    {
      method: 'POST',
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { inline_data: { mime_type: imagem.tipoMime, data: imagem.conteudo.toString('base64') } },
              { text: 'A imagem é um código de verificação (letras e números). Responda só com os caracteres, na ordem, sem espaços e sem mais nenhum texto.' },
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      }),
    },
    'Falha ao ler o captcha com IA',
  );
  if (!res.ok) throw await erroProvedor(res, 'Falha ao ler o captcha com IA');
  const corpo = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const texto = (corpo.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').replace(/[^0-9a-z]/gi, '').slice(0, 20);
  if (!texto) throw new ErroApi(502, 'A IA não conseguiu ler o captcha. Tente de novo.', 'ia_resposta_invalida');
  return texto;
}
