include "types.thrift"
namespace go example.service

typedef i64 UserId
const map<string, string> DEFAULT_LABELS = {"environment": "development"}

service UserService {
  types.User getUser(1: UserId id) throws (1: types.NotFound missing),
  oneway void ping(),
}
