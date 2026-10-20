import pg from 'pg';
import { CamelCasePlugin, Kysely, PostgresDialect } from 'kysely';
import { env } from '../config/env.js';
import type { Banco } from './esquema.js';

// date (1082) como texto 'AAAA-MM-DD': evita deslocamento de fuso ao virar Date
pg.types.setTypeParser(1082, (v) => v);

/*
 * Abrir conexão custa caro (TCP + autenticação: ~300 ms com o banco remoto). O pool mantém conexões
 * abertas (min) e só fecha as ociosas acima disso depois de 5 min; keepAlive evita quedas silenciosas.
 */
export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  min: Math.min(env.DB_POOL_MIN, env.DB_POOL_MAX),
  idleTimeoutMillis: 5 * 60_000,
  keepAlive: true,
  // Sinal de vida na conexão parada a cada 10 s: evita que firewall/NAT a derrube por inatividade
  keepAliveInitialDelayMillis: 10_000,
});

/*
 * Conexão parada que cai (ECONNRESET: servidor, firewall ou rede) gera 'error' no pool.
 * Sem este tratamento o Node encerra a API inteira; com ele, o pool descarta a conexão
 * e abre outra na próxima consulta.
 */
pool.on('error', (e) => {
  console.warn(`Conexão ociosa com o banco caiu (${(e as { code?: string }).code ?? e.message}); será reaberta quando necessário.`);
});

/*
 * Enquanto a conexão está EM USO o pool não escuta o 'error' dela: se cair no meio de uma consulta,
 * o evento sem ouvinte derrubaria o processo. A consulta em andamento já recebe o erro (e a conexão é
 * descartada ao ser devolvida); este ouvinte só impede a queda da API.
 */
pool.on('connect', (cliente) => {
  cliente.on('error', () => undefined);
});

/** Abre as conexões mínimas na subida da API, para a 1ª requisição não pagar a conexão */
export async function aquecerPool() {
  const conexoes = await Promise.all(Array.from({ length: Math.min(env.DB_POOL_MIN, env.DB_POOL_MAX) }, () => pool.connect()));
  conexoes.forEach((c) => c.release());
}

/**
 * Conexão "crua". NÃO use direto nas rotas: use comTenant() / comPlataforma() (db/contexto.ts),
 * que abrem a transação com o contexto e a role do RLS.
 */
export const db = new Kysely<Banco>({
  dialect: new PostgresDialect({ pool }),
  plugins: [new CamelCasePlugin()],
});

export type Db = Kysely<Banco>;
