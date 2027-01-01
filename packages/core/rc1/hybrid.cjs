const Codes=require('./codes'),merge=require('./merge.cjs')
module.exports=(raw,rules,pred,meta={})=>{
 const codes=Codes.scan(raw,rules)
 return require('./seasons').plan(raw,merge(raw,Codes.apply(rules,codes),pred),meta).entities
}
