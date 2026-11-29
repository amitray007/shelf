import Parser from 'fast-formula-parser'; import * as functions from '@formulajs/formulajs';
// Dependencies are observed through the parser's reference callbacks. This prototype
// assumes a fixed, acyclic workbook and is not a production formula graph.
const context = new Set(['ROW','ROWS','COLUMN','COLUMNS','SUMIF','INDEX','AVERAGEIF','IF','OFFSET','INDIRECT','CHOOSE','WEBSERVICE']);
const adapted = Object.fromEntries(Object.entries(functions).filter(([k,v])=>typeof v==='function' && !context.has(k)).map(([k,v])=>[k,(...args:any[]) => (v as Function)(...args.map(a=>a?.value ?? a))]));
export class FormulaSheet {
 inputs=new Map<string,string>(); values=new Map<string,any>(); dependents=new Map<string,Set<string>>(); deps=new Map<string,Set<string>>(); current='';
 key(r:number,c:number){return `${r},${c}`;}
 parser=new Parser({functions:adapted, onCell:({row,col}:any)=>this.read(row,col),onRange:({from,to}:any)=>{const a=[];for(let r=from.row;r<=to.row;r++){const row=[];for(let c=from.col;c<=to.col;c++)row.push(this.read(r,c));a.push(row);}return a;}});
 read(r:number,c:number){const k=this.key(r,c); if(this.current){this.deps.get(this.current)!.add(k);if(!this.dependents.has(k))this.dependents.set(k,new Set());this.dependents.get(k)!.add(this.current);}return this.values.get(k)??0;}
 set(r:number,c:number,input:string){this.inputs.set(this.key(r,c),input);}
 calc(k:string){for(const d of this.deps.get(k)??[])this.dependents.get(d)?.delete(k);this.deps.set(k,new Set());const s=this.inputs.get(k)!;this.current=k;const [row,col]=k.split(',').map(Number);try{this.values.set(k,s.startsWith('=')?this.parser.parse(s.slice(1),{row,col,sheet:'Sheet1'}):Number(s));}catch(e){this.values.set(k,e);}finally{this.current='';}}
 full(){for(const k of this.inputs.keys())this.calc(k);}
 edit(r:number,c:number,s:string){const k=this.key(r,c);this.set(r,c,s);const affected=new Set<string>([k]),q=[k];for(let i=0;i<q.length;i++)for(const v of this.dependents.get(q[i])??[])if(!affected.has(v)){affected.add(v);q.push(v);}for(const v of affected)this.calc(v);}
}
