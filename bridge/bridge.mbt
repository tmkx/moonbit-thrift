///|
#export_name("analyze")
pub fn analyze(source : String) -> String {
  @core.analyze_json(source)
}
