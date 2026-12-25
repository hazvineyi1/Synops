import { phenomenonById } from "./practiceLibrary";
export const MUTALE_UNAVAILABLE="Mutale is temporarily unavailable. You can continue writing your own reflection and try again later.";
/** Do not invent a match or show a single diagnosis if the provider cannot supply alternatives. */
export function validatedPhenomena(raw:string){
  const match=raw.match(/\{[\s\S]*\}/);
  let picks:unknown;
  try{picks=match?JSON.parse(match[0]).picks:null;}catch{return [];}
  if(!Array.isArray(picks))return [];
  const seen=new Set<string>();
  const valid:Array<{id:string;label:string;why:string}>=[];
  for(const item of picks){
    if(!item||typeof item.id!=="string"||seen.has(item.id))continue;
    const ph=phenomenonById(item.id);if(!ph)continue;
    seen.add(ph.id);
    valid.push({id:ph.id,label:ph.label,why:typeof item.why==="string"?item.why.replace(/[—–]/g,", ").trim().slice(0,400):""});
    if(valid.length===4)break;
  }
  return valid.length>=2?valid:[];
}
export function validatedFitQuestions(raw:string):string[]{
  const match=raw.match(/\{[\s\S]*\}/);let questions:unknown;
  try{questions=match?JSON.parse(match[0]).questions:null;}catch{return [];}
  if(!Array.isArray(questions)||questions.length!==3)return [];
  const valid=questions.map(q=>typeof q==="string"?q.replace(/[—–]/g,", ").trim().slice(0,500):"");
  return valid.every(q=>q.endsWith("?"))&&new Set(valid).size===3?valid:[];
}
