// Places people name that we do not serve yet, so the chat can say so at once instead of asking for the area again.
const OUTSIDE = ['velachery', 'anna nagar', 'adyar', 'adayar', 't nagar', 't.nagar', 'thiyagaraya nagar', 'tambaram', 'chromepet', 'chrompet', 'porur', 'guindy', 'vadapalani', 'kodambakkam', 'mylapore', 'saidapet',
  'sholinganallur', 'omr', 'perungudi', 'thoraipakkam', 'medavakkam', 'pallikaranai', 'nungambakkam', 'egmore', 'royapuram', 'tondiarpet', 'perambur', 'kolathur', 'villivakkam', 'madhavaram',
  'red hills', 'redhills', 'poonamallee', 'tiruvallur', 'thiruvallur', 'pallavaram', 'ashok nagar', 'kk nagar', 'k k nagar', 'koyambedu', 'arumbakkam', 'aminjikarai', 'kilpauk', 'besant nagar', 'thiruvanmiyur',
  'ecr', 'navalur', 'siruseri', 'kelambakkam', 'guduvanchery', 'urapakkam', 'valasaravakkam', 'virugambakkam', 'ramapuram', 'manapakkam', 'nanganallur', 'triplicane', 'parrys', 'maduravoyal', 'vanagaram',
  'coimbatore', 'madurai', 'trichy', 'salem', 'bangalore', 'bengaluru', 'hyderabad', 'delhi', 'mumbai', 'tirupur', 'vellore', 'kanchipuram', 'pondicherry', 'tirunelveli', 'erode',
  'வேளச்சேரி', 'அண்ணா நகர்', 'அண்ணாநகர்', 'அடையாறு', 'தாம்பரம்', 'போரூர்', 'கிண்டி', 'வடபழனி', 'மயிலாப்பூர்', 'பெரம்பூர்', 'கொளத்தூர்', 'வில்லிவாக்கம்'];

/** A place outside our areas, as they would write it, or undefined. */
export function outsideArea(text: string): string | undefined {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}. ]+/gu, ' ').replace(/\s+/g, ' ')} `;
  const hit = OUTSIDE.filter((p) => (/^[a-z .]+$/.test(p) ? new RegExp(`(^| )${p.replace(/\./g, '\\.')}( |\\.|$)`).test(t) : t.includes(p.replace(/(ம்|்)$/, '')))).sort((a, b) => b.length - a.length)[0];
  return hit?.replace(/(^| )[a-z]/g, (c) => c.toUpperCase());
}
