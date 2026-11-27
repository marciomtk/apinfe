import forge from 'node-forge';
import { CertificadoInvalido } from './erros.js';
import type { Pem } from './plataforma.js';

/**
 * Leitura do certificado digital A1 (.pfx/.p12) com a senha: confere a senha, a chave privada e
 * a validade, e extrai titular e CNPJ (no e-CNPJ ICP-Brasil, o CN é "RAZÃO SOCIAL:CNPJ").
 * O node-forge é JavaScript puro: abre até os .pfx com algoritmos antigos (RC2, comum nos A1 brasileiros)
 * que o OpenSSL 3 do Node 22 recusa.
 */
export interface InfoCertificado {
  titular: string;
  /** Só dígitos; vazio se o certificado não trouxer CNPJ (ex.: e-CPF) */
  cnpj: string;
  validoDe: Date;
  validoAte: Date;
}

/** Bytes → "binary string" do node-forge, em blocos (um array grande estoura a pilha no fromCharCode) */
function binario(bytes: Uint8Array) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
}

function abrir(pfx: Uint8Array, senha: string) {
  try {
    return forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(binario(pfx))), senha);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // senha errada aparece como falha de MAC/descriptografia; o resto é arquivo que não é PFX
    if (/mac|password|decrypt|invalid/i.test(msg)) throw new CertificadoInvalido('Senha do certificado incorreta', 'senha');
    throw new CertificadoInvalido('O arquivo não é um certificado A1 válido (.pfx ou .p12)', 'arquivo');
  }
}

const ehAutoridade = (c: forge.pki.Certificate) => !!(c.getExtension('basicConstraints') as { cA?: boolean } | null)?.cA;

function chaves(p12: forge.pkcs12.Pkcs12Pfx) {
  return [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? []),
  ];
}

const certificados = (p12: forge.pkcs12.Pkcs12Pfx) =>
  (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? []).map((b) => b.cert).filter((c): c is forge.pki.Certificate => !!c);

export function lerCertificadoA1(pfx: Uint8Array, senha: string): InfoCertificado {
  const p12 = abrir(pfx, senha);
  if (!chaves(p12).length) throw new CertificadoInvalido('O certificado não tem a chave privada: exporte o A1 com a chave', 'sem_chave');
  // O certificado da empresa é o que não é de autoridade (sem basicConstraints cA)
  const certs = certificados(p12);
  const cert = certs.find((c) => !ehAutoridade(c)) ?? certs[0];
  if (!cert) throw new CertificadoInvalido('O arquivo não contém um certificado', 'sem_certificado');

  // e-CNPJ ICP-Brasil: o CN vem como "RAZÃO SOCIAL:12345678000199"
  const cn = String(cert.subject.getField('CN')?.value ?? '');
  const cnpj = /:(\d{14})\s*$/.exec(cn)?.[1] ?? /\b(\d{14})\b/.exec(cn)?.[1] ?? '';

  return {
    titular: cn.replace(/:\d{11,14}$/, '').trim(),
    cnpj,
    validoDe: cert.validity.notBefore,
    validoAte: cert.validity.notAfter,
  };
}

/** Chave e certificados em PEM para assinar e para as conexões mTLS (o da empresa primeiro, depois a cadeia) */
export function pemDoCertificadoA1(pfx: Uint8Array, senha: string): Pem {
  const p12 = abrir(pfx, senha);
  const chave = chaves(p12)[0]?.key;
  if (!chave) throw new CertificadoInvalido('O certificado não tem a chave privada', 'sem_chave');
  const certs = certificados(p12).sort((a, b) => Number(ehAutoridade(a)) - Number(ehAutoridade(b)));
  return { key: forge.pki.privateKeyToPem(chave), cert: certs.map((c) => forge.pki.certificateToPem(c)).join('') };
}
