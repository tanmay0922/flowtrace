from django.db import connection
from rest_framework import viewsets, generics, mixins
from rest_framework.decorators import action, api_view
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from .models import Product, Order
from .serializers import ProductSerializer, OrderSerializer


class ProductViewSet(viewsets.ModelViewSet):
    queryset = Product.objects.all()
    serializer_class = ProductSerializer
    permission_classes = [AllowAny]

    @action(detail=True, methods=["post"], url_path="restock")
    def restock(self, request, pk=None):
        Product.objects.filter(pk=pk).update(stock=100)
        return Response({"ok": True})


class OrderList(generics.ListCreateAPIView):
    queryset = Order.objects.select_related("product")
    serializer_class = OrderSerializer


class OrderReadOnly(mixins.ListModelMixin, mixins.RetrieveModelMixin, viewsets.GenericViewSet):
    queryset = Order.objects.all()
    serializer_class = OrderSerializer


@api_view(["GET"])
def stats(request):
    with connection.cursor() as c:
        c.execute("select count(*) from shop_order")
    return Response({})
