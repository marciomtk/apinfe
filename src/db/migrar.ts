/*
 * Migrações em SQL puro (src/db/migracoes/NNNN_nome.sql), aplicadas em ordem, cada uma numa transação.
 *   npm run db:migrar     aplica as pendentes, confere a proteção das tabelas e cria o 1º usuário do adm
 *   npm run db:verificar  só confere a proteção das tabelas de tenant (RLS)
 * Migração aplicada não se edita: crie outra.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { pool } from './conexao.js';
import { gerarHashSenha } from '../core/auth/senha.js';

const PASTA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migracoes');
const TRAVA = 7_240_001; // pg_advisory_lock: evita duas instâncias migrando ao mesmo tempo

async function migrar() {
  const cliente = await pool.connect();
  try {
    await cliente.query('select pg_advisory_lock($1)', [TRAVA]);
    await cliente.query('create table if not exists _migracoes (nome text primary key, aplicada_em timestamptz not null default now())');
    const aplicadas = new Set((await cliente.query<{ nome: string }>('select nome from _migracoes')).rows.map((r) => r.nome));
    const arquivos = fs.readdirSync(PASTA).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

    let novas = 0;
    for (const arquivo of arquivos) {
      if (aplicadas.has(arquivo)) continue;
      const conteudo = fs.readFileSync(path.join(PASTA, arquivo), 'utf8');
      process.stdout.write(`→ ${arquivo} … `);
      try {
        await cliente.query('begin');
        await cliente.query(conteudo);
        await cliente.query('insert into _migracoes (nome) values ($1)', [arquivo]);
        await cliente.query('commit');
        console.log('ok');
        novas++;
      } catch (e) {
        await cliente.query('rollback');
        console.log('FALHOU');
        throw e;
      }
    }
    console.log(novas ? `${novas} migração(ões) aplicada(s).` : 'Banco já está atualizado.');
  } finally {
    await cliente.query('select pg_advisory_unlock($1)', [TRAVA]).catch(() => undefined);
    cliente.release();
  }
}

/** Toda tabela com tenant_id precisa estar com RLS forçado e com política */
async function verificar() {
  const { rows } = await pool.query<{ tabela: string; problema: string }>('select * from tabelas_tenant_desprotegidas()');
  if (rows.length) {
    for (const r of rows) console.error(`✗ ${r.tabela}: ${r.problema}`);
    throw new Error('Há tabelas de tenant sem proteção. Chame registrar_tabela_tenant() na migração delas.');
  }
  console.log('✓ Todas as tabelas de tenant estão isoladas por RLS.');
}

/** Primeiro usuário master da área /adm (só quando ainda não existe nenhum) */
async function usuarioInicial() {
  const cliente = await pool.connect();
  try {
    await cliente.query('begin');
    await cliente.query(`select set_config('app.plataforma', 'on', true)`);
    const { rows } = await cliente.query('select 1 from usuarios_plataforma limit 1');
    if (!rows.length) {
      const senha = process.env.ADM_SENHA_INICIAL || randomBytes(9).toString('base64url');
      await cliente.query(`insert into usuarios_plataforma (nome, usuario, senha_hash, tipo) values ('Administrador', 'admin', $1, 'master')`, [await gerarHashSenha(senha)]);
      console.log(`\n★ Usuário master criado para a área /adm:  usuário "admin"  senha "${senha}"  — troque no primeiro acesso.\n`);
    }
    await cliente.query('commit');
  } catch (e) {
    await cliente.query('rollback');
    throw e;
  } finally {
    cliente.release();
  }
}

const soVerificar = process.argv.includes('--verificar');
try {
  if (!soVerificar) await migrar();
  await verificar();
  if (!soVerificar) await usuarioInicial();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
