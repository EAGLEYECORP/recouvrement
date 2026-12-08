/** Normalise et valide un IBAN (contrôle mod-97, ISO 13616). */
function normalizeIban(raw) {
  return String(raw || '').replace(/\s+/g, '').toUpperCase();
}

function isValidIban(raw) {
  const iban = normalizeIban(raw);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const digits = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  return rem === 1;
}

function maskIban(raw) {
  const iban = normalizeIban(raw);
  return `${iban.slice(0, 4)} •••• •••• ${iban.slice(-4)}`;
}

module.exports = { normalizeIban, isValidIban, maskIban };
