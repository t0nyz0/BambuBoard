const Module=require('node:module');
const path=require('node:path');
const realLoad=Module._load;
Module._load=function(id,parent,isMain){
 if(id==='./mqtt' && parent?.filename===path.resolve(__dirname,'../../src/server.js')){
   const state=process.env.BB_NOTES_TEST_CONNECTION;
   return {createPrinterClient:()=>({status:state,telemetryConnection:state,connect(){},stop(){}})};
 }
 return realLoad.apply(this,arguments);
};
