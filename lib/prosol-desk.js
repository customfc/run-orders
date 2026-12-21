'use strict';
/**
 * Where Prosol order email goes. Since 2026-12-21 that is the shared inbox cfc@prosol.ca
 * (Kaitlyn's email to Mac: "We will also continue to use this while I am back"). It is shared,
 * so greetings carry no name (memory: feedback_no_generic_greeting).
 *
 * KAITLYN_EMAIL still overrides the To address, for compatibility with existing .env files.
 * ALIASES are the Prosol office addresses: mail from them relays the order or asks a branch,
 * so it is never read as a branch's own answer. Kaitlyn's personal address stays in that list
 * because she and her colleagues may still reply from their own mailboxes.
 */
const SHARED = 'cfc@prosol.ca';
const KAITLYN_PERSONAL = 'klazzarotto@prosol.ca';
const GREETING = 'Hi,';

const to = () => process.env.KAITLYN_EMAIL || SHARED;
const aliases = () => [...new Set([to(), SHARED, KAITLYN_PERSONAL].map((a) => a.toLowerCase()))];

module.exports = { SHARED, KAITLYN_PERSONAL, GREETING, to, aliases };
