import {FormulaSheet} from './formula.ts';
const f=new FormulaSheet();f.set(1,1,'1');f.set(1,2,'=A1+1');f.set(1,3,'=B1+1');f.set(1,4,'=A1+C1');f.full();f.edit(1,1,'2');console.log(JSON.stringify({actual:f.values.get('1,4'),expected:6}));
