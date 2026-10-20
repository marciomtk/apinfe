import { env } from '../config/env.js';
import { ErroApi, naoEncontrado, requisicaoInvalida } from './erros.js';

/*
 * Consulta de CNPJ no CNPJá (https://cnpja.com). Sem CNPJA_CHAVE usa a API aberta (open.cnpja.com,
 * poucas consultas por minuto); com a chave, a comercial (api.cnpja.com). O resultado fica 24 h em cache
 * por CNPJ, para não gastar o limite com o mesmo cadastro.
 */

export interface EmpresaCnpj {
  cnpj: string;
  razaoSocial: string;
  nomeFantasia: string;
  /** AAAA-MM-DD */
  dataFundacao: string | null;
  situacao: string;
  /** Código da subclasse, ex.: 4722-9/01 */
  cnae: string;
  cnaeDescricao: string;
  optanteSimples: boolean;
  optanteMei: boolean;
  /** IE ativa no estado da empresa (só com CNPJA_CHAVE: a API aberta não traz inscrições) */
  inscricaoEstadual: string;
  /** Textos em caixa alta (como saem nas notas); cidadeIbge = código IBGE do município (cMun da NF-e) */
  endereco: { cep: string; logradouro: string; numero: string; complemento: string; bairro: string; cidade: string; cidadeIbge: number | null; uf: string };
  /** Só dígitos, com DDD */
  telefone: string;
  email: string;
}

type RespostaCnpja = {
  taxId: string;
  alias?: string | null;
  founded?: string | null;
  status?: { text?: string };
  company?: { name?: string; simples?: { optant?: boolean }; simei?: { optant?: boolean } };
  mainActivity?: { id?: number; text?: string };
  address?: { municipality?: number; street?: string; number?: string; details?: string | null; district?: string; city?: string; state?: string; zip?: string };
  phones?: { area?: string; number?: string }[];
  emails?: { address?: string }[];
  registrations?: { number?: string; state?: string; enabled?: boolean }[];
};

const cache = new Map<string, { dados: EmpresaCnpj; ate: number }>();

const formatarCnae = (id?: number) => {
  const d = String(id ?? '').padStart(7, '0');
  return id ? `${d.slice(0, 4)}-${d.slice(4, 5)}/${d.slice(5)}` : '';
};

/** Caixa alta e sem espaços sobrando (padrão dos cadastros vindos da Receita) */
const alta = (v?: string | null) => (v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

function normalizar(r: RespostaCnpja): EmpresaCnpj {
  const a = r.address ?? {};
  const fone = r.phones?.[0];
  return {
    cnpj: r.taxId,
    razaoSocial: alta(r.company?.name),
    nomeFantasia: alta(r.alias),
    dataFundacao: r.founded ?? null,
    situacao: r.status?.text ?? '',
    cnae: formatarCnae(r.mainActivity?.id),
    cnaeDescricao: r.mainActivity?.text ?? '',
    optanteSimples: !!r.company?.simples?.optant,
    optanteMei: !!r.company?.simei?.optant,
    // IE habilitada no estado do endereço (ou a primeira habilitada)
    inscricaoEstadual: (r.registrations?.find((x) => x.enabled && x.state === a.state) ?? r.registrations?.find((x) => x.enabled))?.number ?? '',
    endereco: {
      cep: a.zip ?? '',
      logradouro: alta(a.street),
      numero: alta(a.number),
      complemento: alta(a.details),
      bairro: alta(a.district),
      cidade: alta(a.city),
      cidadeIbge: Number.isInteger(a.municipality) ? a.municipality! : null,
      uf: alta(a.state),
    },
    telefone: fone ? `${fone.area ?? ''}${fone.number ?? ''}`.replace(/\D/g, '') : '',
    email: (r.emails?.[0]?.address ?? '').toLowerCase(),
  };
}

export async function consultarCnpj(cnpj: string): Promise<EmpresaCnpj> {
  const digitos = cnpj.replace(/\D/g, '');
  if (digitos.length !== 14) throw requisicaoInvalida('CNPJ inválido', { cnpj: 'Informe os 14 dígitos do CNPJ' });
  const salvo = cache.get(digitos);
  if (salvo && salvo.ate > Date.now()) return salvo.dados;

  const comChave = !!env.CNPJA_CHAVE;
  // Inscrições estaduais (registrations) só existem na API comercial
  const url = comChave ? `https://api.cnpja.com/office/${digitos}?registrations=BR` : `https://open.cnpja.com/office/${digitos}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: 'application/json', ...(comChave && { authorization: env.CNPJA_CHAVE }) }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new ErroApi(502, `Não foi possível consultar o CNPJ agora: ${e instanceof Error ? e.message : e}`, 'cnpj_indisponivel');
  }
  if (res.status === 404) throw naoEncontrado('CNPJ não encontrado na Receita Federal');
  if (res.status === 429)
    throw new ErroApi(429, 'Limite de consultas de CNPJ atingido. Aguarde um minuto e tente de novo.', 'cnpj_limite');
  if (!res.ok) throw new ErroApi(502, `A consulta de CNPJ falhou (HTTP ${res.status}). Tente de novo em instantes.`, 'cnpj_indisponivel');

  const dados = normalizar((await res.json()) as RespostaCnpja);
  cache.set(digitos, { dados, ate: Date.now() + 24 * 3_600_000 });
  if (cache.size > 5000) for (const [k, v] of cache) if (v.ate < Date.now()) cache.delete(k);
  return dados;
}
