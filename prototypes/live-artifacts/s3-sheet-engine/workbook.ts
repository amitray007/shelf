export function* workbook():Generator<[number,number,string]> {
 // 1,000-deep chain in column A; 29,000 other formulas. Each row has 100 cells.
 for(let r=1;r<=1000;r++)for(let c=1;c<=100;c++){
  let s=String((r%9)+1);
  if(c===1 && r>1)s=`=A${r-1}+1`;
  else if(c>=72 && !(r===1&&c===100)) {const fs=[`SUM(B${r}:D${r})`,`AVERAGE(B${r}:D${r})`,`IF(B${r}>2,1,0)`,`VLOOKUP(B${r},B${r}:C${r},2,FALSE)`,`INDEX(B${r}:D${r},1,MATCH(C${r},B${r}:D${r},0))`,`ROUND(B${r}/3,2)`,`TEXT(B${r},"0.00")`,`YEAR(DATE(2020,1,2))`];s=`=${fs[(r+c)%fs.length]}`;}
  yield [r,c,s];
 }
}
