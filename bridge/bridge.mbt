///|
#export_name("analyze")
pub fn analyze(source : String) -> String {
  @core.analyze_json(source)
}

///|
#export_name("definitionQuery")
pub fn definition_query(analysis_json : String, offset : Int32) -> String {
  @core.definition_query_json(analysis_json, offset)
}

///|
#export_name("definitionTarget")
pub fn definition_target(
  symbols_json : String,
  name : String,
  kind : String,
) -> String {
  @core.definition_target_json(symbols_json, name, kind)
}
