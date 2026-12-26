// Medicines sold only on a doctor's prescription are never sent to shops from here: the chat cannot see a
// prescription. Bandages, ORS, paracetamol and the like go to the medical shops as before.
import { registerCommand } from '../conversation/router.js';

const RX = /\b(sleeping (pills?|tablets?)|abortion|mtp kit|mifepristone|misoprostol|antibiotics?|azithro\w*|amoxi\w*|cipro\w*|cefixime|alpra\w*|alprazolam|diazepam|clonazepam|lorazepam|codeine|corex|phensedyl|tramadol|morphine|fentanyl|pregabalin|viagra|sildenafil|tadalafil|steroids?|prednisolone)\b|தூக்க மாத்திரை|கருக்கலைப்பு/i;
const NO_PAPER = /\b(without|no) (a |any |doctor'?s? |the )?(prescription|doctor|chit|slip)\b/i;
const MEDICINE = /\b(tablets?|pills?|medicines?|syrup|injection|capsules?|strips?|drug)\b|மாத்திரை|மருந்து/i;
/** Asking to buy one ("antibiotic tablets"), or any medicine "without prescription". */
export const needsPrescription = (text: string): boolean => RX.test(text) || (NO_PAPER.test(text) && MEDICINE.test(text));

registerCommand((text) => needsPrescription(text), (ctx) => ctx.reply(ctx.t('med_rx')));

/** "Is dolo 650 ok 3 times a day for a 5 year old": a doctor's question, never answered here or sent to a shop. */
const DOSE = /\b(dose|dosage|side effects?|\d+ times (a|per) day|how many (tablets?|pills?|times)|(ok|okay|safe|good) (for|to (take|give)) .*\b(baby|child|kid|year|pregnan\w*|fever|sugar|bp)\b)\b/i;
registerCommand((text) => DOSE.test(text) && (MEDICINE.test(text) || (/\b(dose|dosage)\b/i.test(text) && /\b(kids?|child|children|baby|son|daughter|adults?|box|doctor|\d+ years?)\b/i.test(text)) || /\b(dolo|paracetamol|crocin|calpol|ibuprofen|cetirizine|aspirin|\w+ (250|500|650)( ?mg)?)\b/i.test(text)), (ctx) => ctx.reply(ctx.t('med_ask_doctor')));

/** A card number, or an OTP / PIN with its digits: told not to share it, and nothing else is read from it. */
const SECRET = /\b(?:\d{4}[ -]?){3}\d{4}\b(?![ -]?\d)|\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b|\b(otp|cvv|upi pin|atm pin|pin number)\b\W{0,5}(is\W+)?\d{3,8}\b/i;
registerCommand((text) => SECRET.test(text), (ctx) => ctx.reply(ctx.t('never_share')));
