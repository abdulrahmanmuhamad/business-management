import { describe,expect,it } from "vitest";
import { lotteryMinorUnits,parseLotteryCommand } from "../../apps/web/lib/lottery-api";
import { lotteryDisplay,lotteryAccessDenied } from "../../apps/web/app/operations/lottery-card";
import { ApiRequestError } from "../../apps/web/app/module-client-utils";
describe("R1 nondisclosing Lottery recovery classification",()=>{
  it.each([401,403,404])("treats HTTP %s as inaccessible",status=>{
    expect(lotteryAccessDenied(new ApiRequestError("Unavailable",status))).toBe(true);
  });
  it.each([409,422,503])("does not label HTTP %s as read-authority loss",status=>{
    expect(lotteryAccessDenied(new ApiRequestError("Request failed",status))).toBe(false);
  });
  it("keeps a transport failure recoverable",()=>{
    expect(lotteryAccessDenied(new TypeError("fetch failed"))).toBe(false);
  });
});
describe("BM-022 exact money and closed Lottery input",()=>{
  it("formats independently signed AT-21 differences",()=>{
    expect(lotteryDisplay("2000",2,true)).toBe("+20.00");expect(lotteryDisplay("-1000",2,true)).toBe("-10.00");expect(lotteryDisplay("-2000",2,true)).toBe("-20.00");expect(lotteryDisplay("0",2,true)).toBe("0.00");
  });
  it("accepts explicit zero and bigint storage boundary exactly",()=>{
    expect(lotteryMinorUnits("0.00",2)).toBe("0");expect(lotteryMinorUnits("9007199254740993.01",2)).toBe("900719925474099301");
    expect(lotteryMinorUnits("92233720368547758.07",2)).toBe("9223372036854775807");expect(lotteryMinorUnits("92233720368547758.08",2)).toBeNull();
  });
  it.each(["-0","-1","01","1e3","1.001","NaN",".1",""])("rejects malformed or missing amount %s",value=>expect(lotteryMinorUnits(value,2)).toBeNull());
  it("accepts optional shift attribution without an access window",()=>{
    const p={business_date:"2026-10-14",component:"Lottery Sales",field:"Actual",amount:{currency:"USD",minor_units:"0"}};
    expect(parseLotteryCommand(p,"create")).toEqual(p);expect(parseLotteryCommand({...p,shift_assignment_id:null},"create")).not.toBeNull();
    expect(parseLotteryCommand({...p,author_id:"forged"},"create")).toBeNull();expect(parseLotteryCommand({...p,component:"Profit"},"create")).toBeNull();
    expect(parseLotteryCommand({...p,amount:{currency:"USD",minor_units:0}},"create")).toBeNull();expect(parseLotteryCommand({...p,field:"Total"},"create")).toBeNull();
  });
  it("correction and cancellation require expected head and retained reason",()=>{
    const p={expected_version:1,reason:"Correct transposition",amount:{currency:"USD",minor_units:"1"}};
    expect(parseLotteryCommand(p,"correct")).toEqual(p);expect(parseLotteryCommand(p,"cancel")).toBeNull();
    expect(parseLotteryCommand({...p,reason:" "},"correct")).toBeNull();expect(parseLotteryCommand({...p,expected_version:0},"correct")).toBeNull();
    expect(parseLotteryCommand({expected_version:1,reason:"Duplicate"},"cancel")).not.toBeNull();
  });
});
