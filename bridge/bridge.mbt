///|
#export_name("analyze")
pub fn analyze(source : String) -> String {
  @core.analyze_json(source)
}

///|
#export_name("analyzeApache")
pub fn analyze_apache(source : String) -> String {
  @core.analyze_json(source, apache_field_ids=true)
}

///|
#export_name("analyzeFbthrift")
pub fn analyze_fbthrift(source : String) -> String {
  @core.analyze_json(source, fbthrift_numbers=true)
}

///|
#export_name("analyzeThriftgo")
pub fn analyze_thriftgo(source : String) -> String {
  @core.analyze_json(source, thriftgo_numbers=true)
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

///|
#export_name("hoverQuery")
pub fn hover_query(analysis_json : String, offset : Int32) -> String {
  @core.hover_query_json(analysis_json, offset)
}

///|
#export_name("hoverTarget")
pub fn hover_target(
  symbols_json : String,
  name : String,
  kind : String,
) -> String {
  @core.hover_target_json(symbols_json, name, kind)
}

///|
#export_name("completionQuery")
pub fn completion_query(source : String, offset : Int32) -> String {
  @core.completion_query_json(source, offset)
}

///|
#export_name("foldingSpans")
pub fn folding_spans(source : String) -> String {
  @core.folding_spans_json(source)
}

///|
#export_name("formatPlan")
pub fn format_plan(source : String) -> String {
  @core.format_plan_json(source)
}

///|
#export_name("selectionSpans")
pub fn selection_spans(source : String) -> String {
  @core.selection_spans_json(source)
}
