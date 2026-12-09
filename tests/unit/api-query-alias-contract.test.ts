import ts from "typescript";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { incomingSearchParams, queryReadForMethod } from "../../scripts/api-contract-from-code.mjs";

describe("incoming request query aliases in the API contract",()=>{
  it("follows real Request URL aliases and excludes an external provider's aliased query",()=>{
    const name="/synthetic-query-origin.ts",source=`
      interface Request {url:string}
      declare class URL {constructor(input:string);searchParams:{get(key:string):string|null;getAll(key:string):string[]}}
      function handler(request:Request) {
        const url=new URL(request.url), params=url.searchParams, alias=params;
        const raw=request.url, forwarded=new URL(raw).searchParams;
        const provider=new URL('https://provider.example.test/hook?token=private').searchParams;
        const unrelated={get:(key:string)=>key};
        let mutable=new URL(request.url).searchParams;mutable=provider;
        alias.get('business_date');forwarded.getAll('location');provider.get('provider_token');unrelated.get('unrelated');mutable.get('mutable_provider_token');
      }`;
    const host=ts.createCompilerHost({noLib:true});
    host.getSourceFile=(file,language)=>file===name?ts.createSourceFile(name,source,language,true):undefined;
    host.fileExists=file=>file===name;host.readFile=file=>file===name?source:undefined;
    const program=ts.createProgram([name],{noLib:true},host),checker=program.getTypeChecker(),file=program.getSourceFile(name);
    if(!file)throw new Error("Missing ordinary query fixture");
    const actual:Record<string,boolean>={};
    const visit=(node:ts.Node)=>{
      if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&['get','getAll'].includes(node.expression.name.text)){
        const argument=node.arguments[0];
        if(argument&&ts.isStringLiteral(argument))actual[argument.text]=incomingSearchParams(checker,node.expression.expression);
      }
      ts.forEachChild(node,visit);
    };
    visit(file);expect(actual).toEqual({business_date:true,location:true,provider_token:false,unrelated:false,mutable_provider_token:false});
  });
  it("keeps GET-only query reads out of a shared write handler",()=>{
    const name="/synthetic-method-query.ts",source=`
      interface Request {url:string;method:string}
      declare class URL {constructor(input:string);searchParams:{get(key:string):string|null}}
      function shared(request:Request) {
        const params=new URL(request.url).searchParams;
        if(request.method==='GET') {params.get('business_date');}
        const read=request.method==='GET';
        if(read) {params.get('from');} else {const body='write body';}
        request.method==='GET' && params.get('through');
        request.method!=='GET' ? undefined : params.get('selected');
      }`;
    const host=ts.createCompilerHost({noLib:true});
    host.getSourceFile=(file,language)=>file===name?ts.createSourceFile(name,source,language,true):undefined;
    host.fileExists=file=>file===name;host.readFile=file=>file===name?source:undefined;
    const program=ts.createProgram([name],{noLib:true},host),checker=program.getTypeChecker(),file=program.getSourceFile(name);
    if(!file)throw new Error("Missing shared-method fixture");
    const actual:Record<string,string[]>={GET:[],POST:[],PUT:[]};
    const visit=(node:ts.Node)=>{
      if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&node.expression.name.text==='get'){
        const argument=node.arguments[0];
        if(argument&&ts.isStringLiteral(argument))for(const method of Object.keys(actual))if(queryReadForMethod(checker,node,method))actual[method]?.push(argument.text);
      }
      ts.forEachChild(node,visit);
    };
    visit(file);expect(actual).toEqual({GET:['business_date','from','through','selected'],POST:[],PUT:[]});
    const contract=JSON.parse(readFileSync('docs/m0/contracts/openapi.json','utf8'));
    const query=(path:string,method:string)=>(contract.paths[path][method].parameters??[]).filter((p:{in:string})=>p.in==='query').map((p:{name:string})=>p.name);
    expect(query('/locations/{locationId}/fuel/day','get')).toContain('business_date');
    expect(query('/locations/{locationId}/fuel/day','post')).toEqual([]);
    expect(query('/locations/{locationId}/calendar-pattern','get')).toEqual(['from','through']);
    expect(query('/locations/{locationId}/calendar-pattern','put')).toEqual([]);
  });

});
