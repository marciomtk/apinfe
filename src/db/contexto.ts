import { sql, type Kysely, type QueryResult, type RawBuilder } from 'kysely';
import { env } from '../config/env.js';
import { db } from './conexao.js';
import type { Banco } from './esquema.js';

/**
 * Conexão dentro da transação com contexto (aberta por comTenant/comPlataforma).
 * Não chame trx.transaction() dentro dela: a transação já está aberta.
 */
export type Trx = Kysely<Banco>;

let roleApp: string | null = null;

/**
 * Confere, na subida da API, se dá para usar a role da aplicação (SET LOCAL ROLE).
 * Sem ela, se o usuário do banco for superusuário/BYPASSRLS, o isolamento por tenant NÃO vale:
 * nesse caso a API se recusa a subir.
 */
export async function verificarIsolamento() {
  const { rows } = await sql<{ superusuario: boolean; bypass: boolean; membro: boolean | null }>`
    select r.rolsuper as superusuario, r.rolbypassrls as bypass,
           case when exists (select 1 from pg_roles where rolname = ${env.DB_ROLE_APP})
                then pg_has_role(current_user, ${env.DB_ROLE_APP}, 'member') end as membro
    from pg_roles r where r.rolname = current_user
  `.execute(db);
  const r = rows[0];
  if (env.DB_ROLE_APP && !/^[a-z_][a-z0-9_]*$/.test(env.DB_ROLE_APP)) throw new Error('DB_ROLE_APP inválida (use letras minúsculas, números e _)');
  if (env.DB_ROLE_APP && r.membro) {
    roleApp = env.DB_ROLE_APP;
    return;
  }
  if (r.superusuario || r.bypass) {
    const role = env.DB_ROLE_APP || 'rinoerp_app';
    throw new Error(
      'O usuário do banco ignora o RLS (superusuário/BYPASSRLS): sem uma role da aplicação o isolamento por tenant não vale. ' +
        `Defina DB_ROLE_APP=${role} no .env e rode as migrações (npm run db:migrar) com um usuário que possa criá-la, ou peça ao DBA: ` +
        `CREATE ROLE ${role} NOLOGIN NOBYPASSRLS; GRANT ${role} TO <usuário da API>;`,
    );
  }
  // DB_ROLE_APP vazio = escolha explícita de usar o próprio usuário (que, chegando aqui, está sujeito ao RLS)
  if (env.DB_ROLE_APP) console.warn(`Role "${env.DB_ROLE_APP}" indisponível; usando o próprio usuário do banco (sujeito ao RLS).`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Só UUIDs (vindos do token assinado) entram no comando de abertura; qualquer outra coisa é recusada */
const idSeguro = (v: string | undefined) => {
  if (v && !UUID.test(v)) throw new Error('Identificador de contexto inválido');
  return v ?? '';
};

async function abrir<T>(config: { tenantId?: string; usuarioId?: string; plataforma?: boolean; leitura?: boolean }, fn: (trx: Trx) => Promise<T>): Promise<T> {
  /*
   * BEGIN + contexto + role numa ÚNICA ida e volta ao banco (protocolo simples, várias instruções).
   * set_config(..., true) vale só até o fim desta transação (seguro com pool de conexões).
   */
  const abertura =
    `begin${config.leitura ? ' read only' : ''}; select set_config('app.tenant_id', '${idSeguro(config.tenantId)}', true), ` +
    `set_config('app.usuario_id', '${idSeguro(config.usuarioId)}', true), ` +
    `set_config('app.plataforma', '${config.plataforma ? 'on' : 'off'}', true);` +
    (roleApp ? ` set local role "${roleApp}";` : '');

  try {
    return await executar(abertura, fn, !!config.leitura);
  } catch (e) {
    /*
     * Conexão parada do pool que morreu (servidor reiniciado, timeout de sessão, firewall/NAT): só se descobre
     * ao usá-la, e a 1ª requisição falharia ("não carregou; no F5 carregou"). Se caiu ainda na abertura,
     * nada foi gravado: o pool já descartou a conexão e repetimos uma vez numa nova.
     */
    if (!(e instanceof FalhaNaAbertura)) throw e;
    console.warn(`Conexão do pool estava morta (${descreverErro(e.causa)}); repetindo numa nova.`);
    return executar(abertura, fn, !!config.leitura).catch((e2) => {
      throw e2 instanceof FalhaNaAbertura ? e2.causa : e2;
    });
  }
}

/** Contexto da requisição para as funções de entrada do banco (api_*), que o aplicam antes de tocar nas tabelas */
export interface ContextoDireto {
  tenantId: string;
  usuarioId: string | null;
  /** Role do RLS ('' = o próprio usuário do banco, já sujeito ao RLS) */
  role: string;
}
export function contextoDireto(tenantId: string, usuarioId?: string): ContextoDireto {
  return { tenantId: idSeguro(tenantId), usuarioId: usuarioId ? idSeguro(usuarioId) : null, role: roleApp ?? '' };
}

/**
 * Um comando só, fora de BEGIN/COMMIT: o próprio comando é a transação (grava tudo ou nada) — UMA ida ao banco,
 * para as operações quentes (venda do PDV). Chame funções de entrada api_* (recebem o ContextoDireto).
 * Conexão parada que caiu é repetida uma vez: use só com operações idempotentes.
 */
export async function comandoDireto<R>(consulta: RawBuilder<R>): Promise<QueryResult<R>> {
  try {
    return await consulta.execute(db);
  } catch (e) {
    if (!erroDeConexao(e)) throw e;
    console.warn(`Conexão do pool estava morta (${descreverErro(e)}); repetindo o comando numa nova.`);
    return consulta.execute(db);
  }
}

/** Erro de conexão na abertura da transação (antes de qualquer comando da requisição) */
class FalhaNaAbertura extends Error {
  constructor(readonly causa: unknown) {
    super('Falha de conexão ao abrir a transação');
  }
}

const descreverErro = (e: unknown) => (e as { code?: string }).code ?? (e as Error).message;

/** Conexão inutilizável (rede ou servidor encerrou a sessão), em vez de erro do comando em si */
function erroDeConexao(e: unknown) {
  const codigo = String((e as { code?: string }).code ?? '');
  const mensagem = String((e as Error)?.message ?? '');
  return (
    ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED'].includes(codigo) ||
    codigo.startsWith('08') || // connection_exception
    ['57P01', '57P02', '57P03', '57P05'].includes(codigo) || // servidor encerrou / sessão ociosa expirou
    /Connection terminated|not queryable|Client has encountered a connection error/i.test(mensagem)
  );
}

/**
 * Abre, executa e fecha a transação. Na leitura (`begin read only`: o banco recusa qualquer gravação), o resultado
 * volta sem esperar o commit, que não tem o que gravar: uma ida e volta a menos ao banco em cada consulta (GET).
 * A conexão só volta ao pool depois do commit.
 */
function executar<T>(abertura: string, fn: (trx: Trx) => Promise<T>, leitura = false) {
  return new Promise<T>((resolve, reject) => {
    db.connection()
      .execute(async (conexao) => {
        try {
          await sql.raw(abertura).execute(conexao);
        } catch (e) {
          throw erroDeConexao(e) ? new FalhaNaAbertura(e) : e;
        }
        try {
          const resultado = await fn(conexao);
          if (leitura) resolve(resultado);
          await sql.raw('commit').execute(conexao);
          resolve(resultado);
        } catch (e) {
          await sql.raw('rollback').execute(conexao).catch(() => undefined);
          throw e;
        }
      })
      // Depois de responder (leitura), uma falha no commit não muda nada: o reject é ignorado
      .catch(reject);
  });
}

/**
 * Executa `fn` numa transação do tenant: o banco só enxerga e grava registros dele,
 * preenche tenant_id/codigo/auditoria sozinho. É o único jeito de acessar dados do ERP.
 * `leitura` (GET): transação só de leitura, que responde sem esperar o commit; se a consulta gravar algo
 * (erro 25006 do Postgres), repete uma vez numa transação normal.
 */
export async function comTenant<T>(tenantId: string, usuarioId: string | undefined, fn: (trx: Trx) => Promise<T>, leitura = false) {
  if (!leitura) return abrir({ tenantId, usuarioId }, fn);
  try {
    return await abrir({ tenantId, usuarioId, leitura }, fn);
  } catch (e) {
    // Consulta que também grava (ex.: cria os perfis padrão na 1ª vez): repete numa transação normal
    if ((e as { code?: string }).code !== '25006') throw e;
    return abrir({ tenantId, usuarioId }, fn);
  }
}

/** Transação da plataforma (área /adm): enxerga todos os tenants. Use só nos módulos da plataforma. */
export function comPlataforma<T>(usuarioId: string | undefined, fn: (trx: Trx) => Promise<T>) {
  return abrir({ usuarioId, plataforma: true }, fn);
}

/**
 * Define o autor das gravações seguintes desta transação, quando a requisição não tem login
 * (ex.: "Esqueci minha senha"): o log mostra o próprio usuário. Com tenantId, o log fica no escopo do ERP.
 */
export async function assumirUsuario(trx: Trx, usuarioId: string, tenantId?: string) {
  await sql`select set_config('app.usuario_id', ${idSeguro(usuarioId)}, true), set_config('app.tenant_id', ${idSeguro(tenantId)}, true)`.execute(trx);
}

/** Próximo número de uma sequência do tenant (ex.: `nfce:65:1`), na mesma transação */
export async function proximoNumero(trx: Trx, chave: string, tenantId?: string) {
  const { rows } = await sql<{ n: string }>`select proximo_numero(coalesce(${tenantId ?? null}::uuid, app_tenant_id()), ${chave}) as n`.execute(trx);
  return Number(rows[0].n);
}
