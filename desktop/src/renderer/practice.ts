import type {CaptionMode} from '../shared/captions'
export type Stage={mode:CaptionMode;speed:number}
export const standard:Stage[]=[
 {mode:'none',speed:1},{mode:'none',speed:.8},{mode:'original',speed:1},
 {mode:'both',speed:1},{mode:'none',speed:1.2}
]
export type Card={level:number;due:number}
export function schedule(level:number,success:boolean,day:number):Card{
 if(!success)return {level:0,due:day}
 const gaps=[1,2,4,8,15]
 return {level:Math.min(4,level+1),due:day+gaps[level]}
}
export function localDay(d=new Date()){
 return Math.floor(Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())/86400000)
}
export function words(text:string){
 return text.toLowerCase().replace(/[’']/g,'').match(/[\p{L}\p{N}]+/gu)??[]
}
export function checkWords(input:string,correct:string){
 const actual=words(input), expected=words(correct)
 return expected.length>0 && actual.length===expected.length && actual.every((word,i)=>expected[i]===word)
}
