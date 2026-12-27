/**
 * Runs on an element: the part of it that can be seen inside its own document,
 * or null when it is scrolled out of view. Every box around it that cuts off
 * its content (scrolling lists, hidden overflow) is taken into account; the
 * window itself is not, because a full-page picture shows more than that.
 * With `inner`, starts from the area inside the element's border: for an
 * iframe, the area its page is shown in.
 */
export const VISIBLE_RECT_FN = `function(inner){
  var view=this.ownerDocument.defaultView,root=this.ownerDocument.documentElement,body=this.ownerDocument.body;
  function inside(e){
    var r=e.getBoundingClientRect();
    var sx=e.offsetWidth?r.width/e.offsetWidth:1,sy=e.offsetHeight?r.height/e.offsetHeight:1;
    var x=r.left+e.clientLeft*sx,y=r.top+e.clientTop*sy;
    return {left:x,top:y,right:x+e.clientWidth*sx,bottom:y+e.clientHeight*sy};
  }
  var r=inner?inside(this):this.getBoundingClientRect();
  var left=r.left,top=r.top,right=r.right,bottom=r.bottom;
  var el=this,position=view.getComputedStyle(this).position;
  for(;;){
    // Open dialogs and popovers are shown above the page, outside every list.
    if(el.matches(':modal,:popover-open,:fullscreen'))break;
    var up=el.assignedSlot||el.parentElement||(el.getRootNode()||{}).host;
    if(!up||up===root)break;
    el=up;
    var s=view.getComputedStyle(up);
    // Fixed and absolute elements are only cut off by the box they are placed in.
    var holds=s.transform!=='none'||s.translate!=='none'||s.scale!=='none'||s.rotate!=='none'||
      s.perspective!=='none'||s.filter!=='none'||s.backdropFilter!=='none'||
      /paint|layout|strict|content/.test(s.contain)||/transform|perspective|filter/.test(s.willChange);
    if(!holds&&(position==='fixed'||(position==='absolute'&&s.position==='static')))continue;
    position=s.position;
    // Parts of an SVG drawing have no box of this kind.
    if(!('offsetWidth' in up))continue;
    if(/^(inline|contents|table-(row|column|header|footer).*)$/.test(s.display))continue;
    // The overflow of body belongs to the window unless html has its own.
    if(up===body&&view.getComputedStyle(root).overflowX==='visible')continue;
    var box=inside(up);
    if(s.overflowX!=='visible'){left=Math.max(left,box.left);right=Math.min(right,box.right);}
    if(s.overflowY!=='visible'){top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);}
  }
  return right>left&&bottom>top?{x:left,y:top,width:right-left,height:bottom-top}:null;
}`

/**
 * Visible rect as above, plus `point`: a spot on the element's first visible
 * line when it has more than one box (an inline link wrapped over two lines),
 * so a click there lands on the element instead of the gap between lines.
 */
export const VISIBLE_RECT_WITH_POINT_FN = `function(inner){
  var r=(${VISIBLE_RECT_FN}).call(this,inner);
  if(!r)return null;
  try{
    var rects=this.getClientRects?this.getClientRects():[];
    if(rects&&rects.length>1){
      for(var i=0;i<rects.length;i++){
        var q=rects[i];
        var left=Math.max(q.left,r.x),top=Math.max(q.top,r.y);
        var right=Math.min(q.right,r.x+r.width),bottom=Math.min(q.bottom,r.y+r.height);
        if(right>left&&bottom>top){r.point={x:(left+right)/2,y:(top+bottom)/2};break;}
      }
    }
  }catch(e){}
  try{
    var doc=this.ownerDocument;
    if(doc&&typeof doc.elementFromPoint==='function'&&r){
      var pt=r.point||{x:r.x+r.width/2,y:r.y+r.height/2};
      var view=doc.defaultView||window;
      var style=view&&view.getComputedStyle?view.getComputedStyle(this):null;
      var pointerEvents=style&&style.pointerEvents;
      if(pointerEvents!=='none'&&pt.x>=0&&pt.y>=0&&pt.x<(view.innerWidth||1e9)&&pt.y<(view.innerHeight||1e9)){
        var related=function(node){
          var ok=node===this||(node.contains&&node.contains(this))||(this.contains&&this.contains(node));
          if(!ok&&this.labels){
            ok=Array.prototype.some.call(this.labels,function(l){return l===node||l.contains(node)||node.contains(l);});
          }
          if(!ok&&node.control===this)ok=true;
          if(!ok&&node.getRootNode){
            var root=node.getRootNode();
            for(var h=0;root&&root.host&&h<10;h++){
              if(root.host===this){ok=true;break;}
              root=root.host.getRootNode&&root.host.getRootNode();
            }
          }
          return !!ok;
        };
        var hit=doc.elementFromPoint(pt.x,pt.y);
        for(var d=0;hit&&hit.shadowRoot&&hit.shadowRoot.elementFromPoint&&d<10;d++){
          if(related.call(this,hit))break;
          var inner=hit.shadowRoot.elementFromPoint(pt.x,pt.y);
          if(!inner||inner===hit)break;
          hit=inner;
        }
        if(hit&&!related.call(this,hit))return null;
      }
    }
  }catch(e){}
  return r;
}`
