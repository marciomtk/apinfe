import forge from 'node-forge';
import { requisicaoInvalida } from './erros.js';

/**
 * Leitura do certificado digital A1 (.pfx/.p12) com a senha: confere a senha, a chave privada e
 * a validade, e extrai titular e CNPJ (no e-CNPJ ICP-Brasil, o CN é "RAZÃO SOCIAL:CNPJ").
 */
export interface InfoCertificado {
  titular: string;
  /** Só dígitos; vazio se o certificado não trouxer CNPJ (ex.: e-CPF) */
  cnpj: string;
  validoDe: Date;
  validoAte: Date;
}

export function lerCertificadoA1(pfx: Buffer, senha: string): InfoCertificado {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, senha);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // senha errada aparece como falha de MAC/descriptografia; o resto é arquivo que não é PFX
    if (/mac|password|decrypt|invalid/i.test(msg)) throw requisicaoInvalida('Senha do certificado incorreta', { senha: 'Senha incorreta' });
    throw requisicaoInvalida('O arquivo não é um certificado A1 válido (.pfx ou .p12)', { arquivo: 'Arquivo inválido' });
  }

  const certs = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
  const chaves = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? []),
  ];
  if (!chaves.length) throw requisicaoInvalida('O certificado não tem a chave privada: exporte o A1 com a chave', { arquivo: 'Sem chave privada' });
  // O certificado da empresa é o que não é de autoridade (sem basicConstraints cA)
  const cert =
    certs.map((b) => b.cert).find((c) => c && !(c.getExtension('basicConstraints') as { cA?: boolean } | null)?.cA) ?? certs[0]?.cert;
  if (!cert) throw requisicaoInvalida('O arquivo não contém um certificado', { arquivo: 'Arquivo inválido' });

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

/**
 * Chave e certificados em PEM para conexões mTLS (https `key`/`cert`). O Node 22 (OpenSSL 3) recusa .pfx
 * com algoritmos antigos (RC2, comum nos A1 brasileiros): o node-forge abre qualquer um e converte.
 */
export function pemDoCertificadoA1(pfx: Buffer, senha: string) {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary'))), senha);
  const chaveBag =
    p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0] ??
    p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]?.[0];
  if (!chaveBag?.key) throw requisicaoInvalida('O certificado não tem a chave privada');
  const certs = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? []).map((b) => b.cert).filter((c): c is forge.pki.Certificate => !!c);
  // O da empresa primeiro (não é de autoridade), depois a cadeia
  certs.sort((a, b) => Number(!!(a.getExtension('basicConstraints') as { cA?: boolean } | null)?.cA) - Number(!!(b.getExtension('basicConstraints') as { cA?: boolean } | null)?.cA));
  return { key: forge.pki.privateKeyToPem(chaveBag.key), cert: certs.map((c) => forge.pki.certificateToPem(c)).join('') };
}
